import express from "express"; //libreria para uso de servidor
import expressSession from "express-session"; //libreria para sesion de usuario
import bodyparser from "body-parser" //middleware para tomar variables desde EJS en js
import bcrypt from "bcrypt"; //libreria para comparación de contraseñas
import {createPDF} from './reportePDF.js'; //funcion createPDF importada de reportePDF.js
import { transporter, mailOptions } from "./envioEmail.js";//funciones transporter y mailOptions importadas de envioEmail.js
import dotenv from 'dotenv'; //libreria para uso de archivo .env (variables de entorono para configuraciones)
import sharp from "sharp"; //libreria para procesamiento de imagenes de firmas
import multer from "multer"; //middleware para manejar la subida de imagen a la base de datos
import path from "path"; //libreria para manejar rutas de archivos
import fs from "fs"; //libreria para sistema de archivos
import { fileURLToPath } from 'url'; //para obtener __dirname en ES modules
import db from "./db.js"; //pool de conexiones a base de datos PostgreSQL
import { transaction } from "./db-helpers.js"; //transaccion con rollback automatico

// Definir __dirname para ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Cargar configuración según el entorno
const configPath = process.env.NODE_ENV === 'production' ? './config.env.production' : './config.env.local';
dotenv.config({ path: configPath }); //asignamos path para dotenv de configuraciones para emailHost y contraseñas

const app= express(); //declaramos nuestro servidor como variable app
const port=3000; //asignamos nuestro puerto para ser el 3000
const PAGINATION_LIMIT = 20; // Registros por página

app.use(expressSession({
  secret: process.env.SESSION_SECRET || 'mi-secreto-temporal-cambiar',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 86400000, //24 hrs
    httpOnly: true, // Previene acceso desde JavaScript
    secure: false // Cambiar a true si usas HTTPS
  }
}));

const transportador =transporter(); //funcion traida desde ./envioEmail.js y programada con loss datos del host, puerto etc del servicio email transportador

// Configuración de multer para guardar archivos (fotos/videos) en disco
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        // Crear carpeta específica para cada orden: public/uploads/ordenes/{folio}/
        const folio = req.body.folio || 'temp';
        const uploadPath = path.join('public', 'uploads', 'ordenes', folio.toString());

        // Crear directorio si no existe
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }

        cb(null, uploadPath);
    },
    filename: nombreArchivoUnico
});

function nombreArchivoUnico(req, file, cb) {
    // Nombre único: timestamp + nombre original
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const ext = path.extname(file.originalname);
    const nombreSinExt = path.basename(file.originalname, ext);
    cb(null, nombreSinExt + '-' + uniqueSuffix + ext);
}

// Cuando el tecnico sube fotos despues, no manda el formulario completo:
// la carpeta tiene que salir del id de la URL y no de req.body.folio.
const uploadPosterior = multer({
    storage: multer.diskStorage({
        destination: function (req, file, cb) {
            const id = parseInt(req.params.id);
            const uploadPath = path.join('public', 'uploads', 'ordenes', String(id || 'temp'));
            if (!fs.existsSync(uploadPath)) fs.mkdirSync(uploadPath, { recursive: true });
            cb(null, uploadPath);
        },
        filename: nombreArchivoUnico
    }),
    limits: { fileSize: 500 * 1024 * 1024 },
    fileFilter: function (req, file, cb) {
        const extensionesPermitidas = /\.(jpeg|jpg|png|gif|mp4|mov|avi|webm|3gp)$/i;
        const esMedio = file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/');
        if (esMedio && extensionesPermitidas.test(file.originalname.toLowerCase())) return cb(null, true);
        console.log(`Archivo rechazado: ${file.originalname} (${file.mimetype})`);
        cb(new Error('Solo se permiten archivos de imagen o video'));
    }
});

const upload = multer({
    storage: storage,
    limits: { fileSize: 500 * 1024 * 1024 }, // 500MB máximo
    fileFilter: function (req, file, cb) {
        // Aceptar imágenes y videos (incluyendo formatos de celular)
        const extensionesPermitidas = /\.(jpeg|jpg|png|gif|mp4|mov|avi|webm|3gp)$/i;
        const esImagen = file.mimetype.startsWith('image/');
        const esVideo = file.mimetype.startsWith('video/');
        const extensionValida = extensionesPermitidas.test(file.originalname.toLowerCase());

        if ((esImagen || esVideo) && extensionValida) {
            return cb(null, true);
        } else {
            console.log(`Archivo rechazado: ${file.originalname} (${file.mimetype})`);
            cb(new Error('Solo se permiten archivos de imagen (jpg, png, gif) o video (mp4, mov, avi, webm, 3gp)'));
        }
    }
});

// La fecha se calcula en cada llamada, no una sola vez al arrancar: el contenedor
// vive semanas y una constante guardaría siempre el día en que se inició el proceso.
const ZONA_HORARIA = 'America/Mexico_City';
const fechaHoy    = () => new Date().toLocaleDateString("es-MX", { timeZone: ZONA_HORARIA }); // DD/MM/AAAA
const fechaHoyISO = () => new Date().toLocaleDateString("en-CA", { timeZone: ZONA_HORARIA }); // AAAA-MM-DD

// Tope de veces que el tecnico puede volver a guardar una orden que ya habia
// guardado antes. La primera vez no cuenta: esa es el llenado, no una edicion.
const MAX_EDICIONES_TECNICO = 5;

// Lo que se vigila al editar: los campos del equipo y del trabajo. Si uno
// cambia queda escrito quien lo cambio y que decia antes, porque una orden
// que se modifica despues de entregada es justo lo que hay que poder probar.
const CAMPOS_VIGILADOS = {
    id_tipo_equipo: 'Tipo de equipo',
    id_marca: 'Marca',
    modelo: 'Modelo',
    serie: 'Serie',
    descripcion_falla: 'Descripcion de la falla',
    volts: 'Volts',
    amperes: 'Amperes',
    watts: 'Watts',
    presion_agua: 'Presion de agua',
    trabajo_realizado: 'Trabajo realizado',
    comentarios: 'Comentarios',
    estado: 'Estado',
    razon_no_completado: 'Razon de no completado',
    piezas_en_espera: 'Piezas en espera',
    fecha_servicio: 'Fecha de cierre'
};

function registrarEdicion(folio, idUsuario, previo, ahora) {
    const cambios = [];
    for (const [campo, etiqueta] of Object.entries(CAMPOS_VIGILADOS)) {
        const antes = previo[campo] ?? null;
        const nuevo = ahora[campo] ?? null;
        if (String(antes ?? '') === String(nuevo ?? '')) continue;
        cambios.push([folio, idUsuario || null, etiqueta,
                      antes === null ? null : String(antes),
                      nuevo === null ? null : String(nuevo)]);
    }
    if (cambios.length === 0) return; // guardar sin cambiar nada no es una edicion

    for (const valores of cambios) {
        db.query(`INSERT INTO ordenes_historial_cambios
                  (id_orden_servicio, id_usuario, campo_modificado, valor_anterior, valor_nuevo)
                  VALUES ($1, $2, $3, $4, $5)`, valores,
            (err) => { if (err) console.log("Error registrando cambio:", err.message); });
    }
    // La primera vez que el tecnico guarda es el llenado de la orden, no una
    // edicion: esos cambios se registran igual, pero no gastan del tope.
    if (!previo.intervenida_por_tecnico) return;
    db.query('UPDATE ordenes_servicio SET ediciones_tecnico = ediciones_tecnico + 1 WHERE id=$1',
        [folio], (err) => { if (err) console.log("Error contando edicion:", err.message); });
}

// Fragmento SQL que se agrega al SET de un UPDATE de ordenes_servicio.
// En cuanto el técnico guarda algo, la orden queda bloqueada para el admin.
// Un tecnico solo tiene que poder abrir las ordenes que le tocaron; el admin,
// todas. Sin esto, cualquiera con sesion podia bajar el PDF de una orden ajena
// con solo cambiar el numero en la direccion.
async function puedeVerLaOrden(req, idOrden) {
    if (req.session.role === 1) return true;
    const id = parseInt(idOrden);
    if (!Number.isInteger(id)) return false;
    const r = await db.query("SELECT 1 FROM ordenes_servicio WHERE id=$1 AND id_usu_tecnico=$2",
                             [id, req.session.userId]);
    return r.rows.length > 0;
}

function marcarIntervencionTecnico(req) {
    if (req.session.role !== 2) return '';
    return `, intervenida_por_tecnico = TRUE,
              fecha_intervencion_tecnico = COALESCE(fecha_intervencion_tecnico, NOW())`;
}

app.use(express.json({ limit: '500mb' }));//parseando las imagenes para usar con req.body, definiendo max peso de 500mb
app.use(express.urlencoded({extended:true, limit: '500mb'}));//parseando el cuerpo de solicitudes HTTP extendido(true) a arrays y anidados para usar req.body

// Un POST sin Content-Type deja req.body en undefined y la primera lectura de
// un campo revienta con 500. Con un objeto vacio cada ruta valida lo suyo.
app.use((req, res, next) => { if (!req.body) req.body = {}; next(); });

// Servir archivos estáticos, pero bloquear acceso directo a uploads de órdenes
app.use(express.static('public', {
    setHeaders: (res, filePath) => {
        if (filePath.includes(path.join('uploads', 'ordenes'))) {
            res.status(403);
            res.end('Acceso no autorizado');
        }
    }
}));

// Ruta protegida para servir archivos de órdenes (solo usuarios autenticados)
app.get('/archivos/:folio/:filename', async (req, res) => {
    if (!req.session.user) {
        return res.status(401).send('No autorizado - Debe iniciar sesión');
    }
    if (!await puedeVerLaOrden(req, req.params.folio)) return res.status(403).send('Acceso no autorizado');

    // El folio tiene que ser un numero y el nombre un archivo suelto. Sin esto,
    // un '..%2f..%2f..' en la URL permite leer cualquier archivo del servidor,
    // incluido config.env.production con las credenciales.
    const folio = req.params.folio;
    const filename = path.basename(req.params.filename);
    if (!/^[0-9]+$/.test(folio)) {
        return res.status(400).send('Folio invalido');
    }

    const filePath = path.join(__dirname, 'public', 'uploads', 'ordenes', folio, filename);

    if (!fs.existsSync(filePath)) {
        return res.status(404).send('Archivo no encontrado');
    }

    res.sendFile(filePath);
});

// Middleware de seguridad: evita caché solo cuando NO hay sesión activa
app.use((req, res, next) => {
  // Si NO hay sesión autenticada, aplicar no-cache
  if (!req.session.isAuthenticated) {
    res.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.header('Pragma', 'no-cache');
    res.header('Expires', 0);
  }
  // Si hay sesión, permitir navegación normal con "atrás"
  next();
});

// ========== FUNCIONES HELPER PARA REGISTRO DE MÁQUINAS ==========

async function registrarMaquina(ordenId, numeroSerie, clienteId, tipoEquipo, marca, modelo, volts, amperes, watts, presionAgua, tiposServicio = [], descripcionFalla = null) {
    // Solo el número de serie es obligatorio. marca y modelo se pueden llenar después.
    if (!numeroSerie || numeroSerie.trim() === '') return;

    const serieNorm  = numeroSerie.trim().toUpperCase();
    const modeloNorm = (modelo && String(modelo).trim() !== '') ? String(modelo).trim().toUpperCase() : null;
    const marcaFinal = (marca === '' || marca === null || marca === undefined) ? null : marca;
    const tipoFinal  = (tipoEquipo === '' || tipoEquipo === null || tipoEquipo === undefined) ? null : tipoEquipo;
    const cliFinal   = (clienteId === '' || clienteId === null || clienteId === undefined) ? null : clienteId;

    try {
        // 1) Match exacto (NULL = NULL via IS NOT DISTINCT FROM)
        let existe = await db.query(
            `SELECT id FROM maquinas
             WHERE numero_serie = $1
               AND id_marca IS NOT DISTINCT FROM $2
               AND modelo   IS NOT DISTINCT FROM $3
             LIMIT 1`,
            [serieNorm, marcaFinal, modeloNorm]
        );

        // 2) Si no hay match exacto y la nueva data trae info, buscar un stub con misma serie
        //    cuyos campos NULL podamos rellenar (compatibilidad con datos parciales)
        if (existe.rows.length === 0 && (marcaFinal !== null || modeloNorm !== null)) {
            existe = await db.query(
                `SELECT id FROM maquinas
                 WHERE numero_serie = $1
                   AND (id_marca IS NULL OR id_marca = $2)
                   AND (modelo   IS NULL OR modelo   = $3)
                 ORDER BY (CASE WHEN id_marca IS NULL THEN 0 ELSE 1 END
                        + CASE WHEN modelo   IS NULL THEN 0 ELSE 1 END) ASC
                 LIMIT 1`,
                [serieNorm, marcaFinal, modeloNorm]
            );
        }

        let maquinaId;

        if (existe.rows.length === 0) {
            // INSERT nueva
            const historial = (descripcionFalla && descripcionFalla.trim() !== '') ? [descripcionFalla.trim()] : [];
            const ins = await db.query(`
                INSERT INTO maquinas (numero_serie, id_cliente, id_tipo_equipo, id_marca, modelo,
                    volts, amperes, watts, presion_agua, primera_orden_id, ultima_orden_id, historial_fallas)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11)
                RETURNING id
            `, [serieNorm, cliFinal, tipoFinal, marcaFinal, modeloNorm,
                volts, amperes, watts, presionAgua, ordenId, historial]);
            maquinaId = ins.rows[0].id;
        } else {
            maquinaId = existe.rows[0].id;
            const reparaciones   = (tiposServicio.includes('5') || tiposServicio.includes(5)) ? 1 : 0;
            const mantenimientos = (tiposServicio.includes('3') || tiposServicio.includes(3)) ? 1 : 0;
            const diagnosticos   = (tiposServicio.includes('2') || tiposServicio.includes(2)) ? 1 : 0;

            // COALESCE: rellena campos NULL con datos nuevos, pero nunca sobrescribe lo existente con NULL.
            const params = [
                ordenId,                                       // $1
                reparaciones, mantenimientos, diagnosticos,    // $2 $3 $4
                marcaFinal, modeloNorm,                        // $5 $6
                tipoFinal, cliFinal,                           // $7 $8
                volts, amperes, watts, presionAgua             // $9 $10 $11 $12
            ];

            let sql = `
                UPDATE maquinas SET
                    ultima_orden_id            = $1,
                    fecha_ultima_actualizacion = CURRENT_TIMESTAMP,
                    total_servicios            = total_servicios + 1,
                    total_reparaciones         = total_reparaciones + $2,
                    total_mantenimientos       = total_mantenimientos + $3,
                    total_diagnosticos         = total_diagnosticos + $4,
                    id_marca                   = COALESCE(id_marca, $5),
                    modelo                     = COALESCE(modelo, $6),
                    id_tipo_equipo             = COALESCE(id_tipo_equipo, $7),
                    id_cliente                 = COALESCE(id_cliente, $8),
                    volts                      = COALESCE($9, volts),
                    amperes                    = COALESCE($10, amperes),
                    watts                      = COALESCE($11, watts),
                    presion_agua               = COALESCE($12, presion_agua)
            `;

            if (descripcionFalla && descripcionFalla.trim() !== '') {
                sql += `, historial_fallas = array_append(historial_fallas, $13) WHERE id = $14`;
                params.push(descripcionFalla.trim(), maquinaId);
            } else {
                sql += ` WHERE id = $13`;
                params.push(maquinaId);
            }

            await db.query(sql, params);
        }

        await actualizarPiezasInstaladas(maquinaId, ordenId);

    } catch (err) {
        console.error('Error registrando máquina:', err);
    }
}

async function actualizarPiezasInstaladas(maquinaId, ordenId) {
    try {
        const piezas = await db.query(
            `SELECT no_parte, descripcion, marca, cantidad
             FROM piezas_danadas
             WHERE id_orden_servicio = $1 AND no_parte IS NOT NULL`,
            [ordenId]
        );

        if (piezas.rows.length === 0) return;

        const maq = await db.query(
            'SELECT piezas_instaladas FROM maquinas WHERE id = $1',
            [maquinaId]
        );
        const piezasActuales = maq.rows[0]?.piezas_instaladas || [];

        piezas.rows.forEach(p => {
            piezasActuales.push({
                no_parte: p.no_parte,
                descripcion: p.descripcion,
                marca: p.marca,
                cantidad: p.cantidad,
                fecha_instalacion: new Date().toISOString().split('T')[0],
                orden_id: ordenId
            });
        });

        await db.query(
            'UPDATE maquinas SET piezas_instaladas = $1 WHERE id = $2',
            [JSON.stringify(piezasActuales), maquinaId]
        );
    } catch (err) {
        console.error('Error actualizando piezas instaladas:', err);
    }
}

// ========== FIN FUNCIONES HELPER ==========

app.get("/", (req, res)=>{ //pagina de inicio sesion
    const error = req.session.error; //mensaje de error en nuestro index.ejs con un if damos instruccion en caso de que exista esta variable (con valor asignado en http.post(/entrar) )
    req.session.error = null; // Limpiar el mensaje de error
    res.header('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.header('Pragma', 'no-cache');
  res.header('Expires', 0);
    res.render("index.ejs", { error });
});

app.post("/entrar", (req, res) =>{ //boton ingresar a sesion (de index.ejs) 
    let usuario= req.body.usuarioId;
    let contraseña= req.body.contraseñaId;
    if(!usuario || !contraseña){
         req.session.error = 'No llenaste un campo';
        res.redirect("/");
    }else{
    db.query('SELECT * FROM usuarios WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1)', [usuario], (err, result) =>{
        if (err){
            console.log("Error query usuarios:", err.message);
            res.redirect("/");
        }else if (result.rows.length === 0) {
            req.session.error = 'Usuario no encontrado';
            res.redirect("/");
        }else{
            let pass= result.rows[0].password;
            let role= result.rows[0].role;
            bcrypt.compare(contraseña, pass, (err, correcto) => {
                if (err) {
                    console.log("Error bcrypt:", err.message);
                     req.session.error = 'Error al autenticar';
                    res.redirect("/");
                } else if (!correcto) {
                    req.session.error = "Contraseña incorrecta";
                     res.redirect("/");
                } else {
                    // Guardar usuario y role en la sesión
                    req.session.user = usuario;
                    req.session.userId = result.rows[0].id;
                    req.session.role = role;
                    req.session.isAuthenticated = true;

                    if (role==1){
                        res.redirect("/menuAdmin");
                    }else if(role==2){
                        res.redirect("/historialPendientesTecnico");
                    }
                }
            });
            }
          
        });
        }
    });

app.all("/crearUsuario", (req, res) =>{ //app.all para aceptar post de boton en /entrar y redirect app.get en /nuevoUsuario para error de "username ya existe"
     if (!req.session.user || req.session.role !== 1) {
    req.session.error = 'No tienes permisos';
    return res.redirect("/");
  }
    const error = req.session.error;
    req.session.error = null; // Limpiar el mensaje de error
    res.render('crearUsuario.ejs', { error });
});

app.post("/nuevoUsuario", (req, res) =>{
    // Dar de alta usuarios es cosa del admin. Antes bastaba con tener sesion:
    // un tecnico podia crearse a si mismo una cuenta de administrador, porque
    // el rol viene del formulario.
    if (!req.session.user || req.session.role !== 1) {
        req.session.error = 'No tienes permisos';
        return res.redirect("/");
    }

    const nuevoUsuarioEs = req.body.nuevoUsuario;
    const nuevaContraseñaEs = req.body.nuevaContraseña;
    const correo = req.body.correo;
    const nombre = req.body.nombre;
    const apellido = req.body.apellido;
    const role = parseInt(req.body.role);

    if (!nuevoUsuarioEs || !nuevaContraseñaEs) {
        req.session.error = 'Falta el usuario o la contraseña';
        return res.redirect('/crearUsuario');
    }
    if (role !== 1 && role !== 2) {
        req.session.error = 'El rol tiene que ser administrador o tecnico';
        return res.redirect('/crearUsuario');
    }

    bcrypt.hash(nuevaContraseñaEs, 10, (err, hashedPassword) => { //cifrando contraseña introducida
        if (err) {
            console.log("Error hash password:", err.message);
            req.session.error = 'No se pudo crear el usuario';
            return res.redirect('/crearUsuario');
        }

        // La fecha la pone postgres. Mandarla formateada como DD/MM/AAAA la
        // rechazaba, asi que ningun alta de usuario estaba funcionando.
        db.query(`INSERT INTO usuarios (username, firstname, lastname, password, email, enabled, createat, role)
                  VALUES ($1, $2, $3, $4, $5, TRUE, NOW(), $6)`,
            [nuevoUsuarioEs, nombre, apellido, hashedPassword, correo, role],
            (err) =>{
                if(err){
                    console.log("Error insert usuario:", err.message);
                    // Pase lo que pase hay que contestar: sin esto la peticion se
                    // quedaba colgada y el navegador esperando para siempre.
                    req.session.error = (err.code === '23505')
                        ? 'El nombre de usuario ya existe'
                        : 'No se pudo crear el usuario';
                    return res.redirect('/crearUsuario');
                }
                console.log("Usuario creado exitosamente");
                res.redirect("/menuAdmin");
            });
    });
});

app.all("/historial", (req, res) =>{ //boton historial completo (de menuAdmin.ejs) para ir a historialCompleto.ejs - acepta GET y POST
     if (!req.session.user || req.session.role !== 1) {
    req.session.error = 'No tienes permisos';
    return res.redirect("/");
  }

  // Si viene de filtrado sin resultados, usar datos de sesión
  if (req.session.historialData) {
      const data = req.session.historialData;
      req.session.historialData = null;
      return res.render("historialCompleto.ejs", data);
  }

  // Paginación
  const page = parseInt(req.query.page) || 1;
  const limit = PAGINATION_LIMIT;
  const offset = (page - 1) * limit;

  // Contar total de órdenes
  db.query("SELECT COUNT(*) FROM ordenes_servicio", (err, countResult) => {
      if(err){
          console.log("Error count ordenes:", err.message);
          return res.redirect("/");
      }
      const totalRecords = parseInt(countResult.rows[0].count);
      const totalPages = Math.ceil(totalRecords / limit);

      // Obtener órdenes paginadas
      db.query("SELECT s.id, TO_CHAR(s.create_at, 'DD-MM-YYYY') AS create_at, id_cliente, estado, nombre FROM public.ordenes_servicio s INNER JOIN clientes c ON (c.id=s.id_cliente) ORDER BY s.Id DESC LIMIT $1 OFFSET $2",
          [limit, offset], (err, result) =>{
              if(err){
                  console.log("Error query:", err.message);
              }else{
                  res.render("historialCompleto.ejs", {
                      historial: result.rows,
                      totalFilas: result.rows.length,
                      currentPage: page,
                      totalPages: totalPages,
                      queryParams: ''
                  });
              }
          });
  });
});

app.post("/filtrado", (req, res) => { //boton filtro en /historial historialCompleto.ejs para folioFiltrado.ejs
     if (!req.session.user) {
    req.session.error = 'No estás autenticado';
    return res.redirect("/");
  }
    let nuevoFiltro = req.body.filtro;
    // Guardar filtro en sesión y redirigir
    req.session.filtroOrdenes = nuevoFiltro;
    res.redirect("/folioFiltrado?page=1");
});

app.get("/folioFiltrado", (req, res) => {
    if (!req.session.user) {
        req.session.error = 'No estás autenticado';
        return res.redirect("/");
    }

    const filtro = req.session.filtroOrdenes;
    if (!filtro) {
        return res.redirect("/historial");
    }

    // Paginación
    const page = parseInt(req.query.page) || 1;
    const limit = PAGINATION_LIMIT;
    const offset = (page - 1) * limit;

    // Contar resultados filtrados
    db.query("SELECT COUNT(*) FROM ordenes_servicio s INNER JOIN clientes c ON (c.id=s.id_cliente) WHERE c.nombre ILIKE $1 OR s.estado ILIKE $1 OR s.id::text ILIKE $1",
        [`%${filtro}%`], (err, countResult) => {
            if (err) {
                console.log("Error count filtrado: " + err.stack);
                return res.redirect("/historial");
            }
            const totalRecords = parseInt(countResult.rows[0].count);

            if (totalRecords === 0) {
                req.session.historialData = { historial: [], totalFilas: 0, notFound: 1, currentPage: 1, totalPages: 0, queryParams: '' };
                return res.redirect("/historial");
            }

            const totalPages = Math.ceil(totalRecords / limit);

            // Obtener resultados paginados
            db.query("SELECT s.id, TO_CHAR(s.create_at, 'DD-MM-YYYY') AS create_at, id_cliente, estado, nombre FROM public.ordenes_servicio s INNER JOIN clientes c ON (c.id=s.id_cliente) WHERE c.nombre ILIKE $1 OR s.estado ILIKE $1 OR s.id::text ILIKE $1 ORDER BY s.id DESC LIMIT $2 OFFSET $3",
                [`%${filtro}%`, limit, offset], (err, result) => {
                    if (err) {
                        console.log("Error filtrado: " + err.stack);
                        return res.redirect("/historial");
                    }
                    res.render("folioFiltrado.ejs", {
                        historial: result.rows,
                        filtro: filtro,
                        currentPage: page,
                        totalPages: totalPages,
                        queryParams: ''
                    });
                });
        });
});

// Vista de detalle de orden (historial inmutable + archivos)
app.get("/orden/:id", async (req, res) => {
    if (!req.session.user) {
        req.session.error = 'No estás autenticado';
        return res.redirect("/");
    }
    if (!await puedeVerLaOrden(req, req.params.id)) return res.status(403).send("Esta orden no es tuya.");

    const ordenId = req.params.id;

    // Query para traer TODOS los datos de la orden con snapshot inmutable
    db.query(`
        SELECT
            o.id as folio,
            TO_CHAR(o.create_at, 'DD-MM-YYYY') AS fecha_creacion,
            TO_CHAR(o.fecha_servicio, 'DD-MM-YYYY') AS fecha_servicio,
            o.estado,
            o.cliente_nombre,
            o.cliente_email,
            o.cliente_rfc,
            o.cliente_telefono,
            o.descripcion_falla,
            o.trabajo_realizado,
            o.comentarios,
            o.modelo,
            o.serie,
            o.volts,
            o.amperes,
            o.watts,
            o.presion_agua,
            o.razon_no_completado,
            o.piezas_en_espera,
            o.intervenida_por_tecnico,
            te.nombre as nombre_tipo_equipo,
            m.nombre as nombre_marca,
            cd.calle_num_ext,
            cd.no_int,
            cd.colonia_localidad,
            cd.codigo_postal,
            cd.ciudad,
            cd.referencia_dir
        FROM ordenes_servicio o
        LEFT JOIN tipos_equipo te ON o.id_tipo_equipo = te.id
        LEFT JOIN marcas m ON o.id_marca = m.id
        LEFT JOIN cliente_direccion cd ON o.id_cliente_direccion = cd.id
        WHERE o.id = $1
    `, [ordenId], (err, ordenResult) => {
        if (err) {
            console.log("Error al obtener orden: " + err.stack);
            return res.redirect("/historial");
        }

        if (ordenResult.rows.length === 0) {
            console.log("Orden no encontrada");
            return res.redirect("/historial");
        }

        const orden = ordenResult.rows[0];

        // Query para traer archivos (fotos/videos)
        db.query(`
            SELECT id, tipo, ruta, nombre_original, orden
            FROM ordenes_archivos
            WHERE id_orden_servicio = $1
            ORDER BY orden ASC
        `, [ordenId], (err, archivosResult) => {
            if (err) {
                console.log("Error al obtener archivos: " + err.stack);
            }

            const archivos = archivosResult ? archivosResult.rows : [];
            const fotos = archivos.filter(a => a.tipo === 'foto');
            const videos = archivos.filter(a => a.tipo === 'video');

            // Query para traer tipos de servicio
            db.query(`
                SELECT ts.nombre as tipo_servicio
                FROM ordenes_servicio_tipos_servicio osts
                JOIN tipos_servicio ts ON osts.id_tipo_servicio = ts.id
                WHERE osts.id_orden_servicio = $1
            `, [ordenId], (err, tiposServicioResult) => {
                if (err) {
                    console.log("Error al obtener tipos de servicio: " + err.stack);
                }

                const tiposServicio = tiposServicioResult ? tiposServicioResult.rows : [];

                // Query para traer piezas dañadas
                db.query(`
                    SELECT no_parte, cantidad, descripcion, marca
                    FROM piezas_danadas
                    WHERE id_orden_servicio = $1
                `, [ordenId], (err, piezasResult) => {
                    if (err) {
                        console.log("Error al obtener piezas: " + err.stack);
                    }

                    const piezas = piezasResult ? piezasResult.rows : [];

                    // Admin ve la vista completa; técnico ve un resumen simple, solo lectura
                    const viewName = req.session.role === 1 ? "ordenDetalle.ejs" : "ordenResumenTecnico.ejs";
                    res.render(viewName, {
                        orden: orden,
                        fotos: fotos,
                        videos: videos,
                        tiposServicio: tiposServicio,
                        piezas: piezas,
                        userRole: req.session.role  // 1=admin, 2=tecnico
                    });
                });
            });
        });
    });
});

// ── Editar / eliminar orden (admin, solo mientras el técnico no la haya tocado) ──

// Devuelve { orden } si el admin todavía puede modificarla, o { error } con el motivo.
async function cargarOrdenEditable(ordenId) {
    const r = await db.query(
        `SELECT id, estado, intervenida_por_tecnico, cliente_nombre, cliente_email, cliente_rfc,
                cliente_telefono, id_usu_tecnico, id_tipo_equipo, id_marca, modelo, serie,
                volts, amperes, watts, presion_agua, descripcion_falla
         FROM ordenes_servicio WHERE id = $1`,
        [ordenId]
    );
    if (r.rows.length === 0) return { error: 'no-existe' };
    if (r.rows[0].intervenida_por_tecnico) return { error: 'bloqueada' };
    return { orden: r.rows[0] };
}

app.get("/orden/:id/editar", async (req, res) => {
    if (!req.session.user || req.session.role !== 1) {
        req.session.error = 'No tienes permisos';
        return res.redirect("/");
    }
    try {
        const ordenId = parseInt(req.params.id);
        const { orden, error } = await cargarOrdenEditable(ordenId);
        if (error) return res.redirect(error === 'no-existe' ? "/historial" : `/orden/${ordenId}`);

        const [tecnicos, tipos] = await Promise.all([
            db.query("SELECT id, username FROM usuarios WHERE role=2 ORDER BY username"),
            db.query("SELECT id_tipo_servicio FROM ordenes_servicio_tipos_servicio WHERE id_orden_servicio=$1", [ordenId])
        ]);

        res.render("ordenEditar.ejs", {
            orden,
            tecnicos: tecnicos.rows,
            tiposSeleccionados: tipos.rows.map(t => String(t.id_tipo_servicio))
        });
    } catch (err) {
        console.log("Error /orden/:id/editar (GET):", err.stack);
        res.redirect("/historial");
    }
});

app.post("/orden/:id/editar", async (req, res) => {
    if (!req.session.user || req.session.role !== 1) {
        req.session.error = 'No tienes permisos';
        return res.redirect("/");
    }
    try {
        const ordenId = parseInt(req.params.id);
        const { error } = await cargarOrdenEditable(ordenId);
        if (error) return res.redirect(error === 'no-existe' ? "/historial" : `/orden/${ordenId}`);

        const b = req.body;
        const tipos = b.checkBox || [];
        const vacioANull = (v) => (v === '' || v === undefined) ? null : v;

        // El snapshot del admin se reescribe para que la comparación admin vs técnico
        // siga midiendo contra los datos correctos.
        const snapshotAdmin = JSON.stringify({
            tipos_servicio: tipos,
            id_tipo_equipo: vacioANull(b.tipo),
            id_marca: vacioANull(b.marca),
            modelo: vacioANull(b.modelo),
            serie: vacioANull(b.serie),
            volts: vacioANull(b.voltaje),
            amperes: vacioANull(b.amperaje),
            watts: vacioANull(b.watts),
            presion_agua: vacioANull(b.presion),
            descripcion_falla: vacioANull(b.fallaReportada)
        });

        await transaction(async (client) => {
            // El AND final protege del caso en que el técnico guarde justo entre
            // que se abrió el formulario y se presionó guardar.
            const upd = await client.query(
                `UPDATE ordenes_servicio SET
                    cliente_nombre=$1, cliente_email=$2, cliente_rfc=$3, cliente_telefono=$4,
                    id_usu_tecnico=$5, id_tipo_equipo=$6, id_marca=$7, modelo=$8, serie=$9,
                    volts=$10, amperes=$11, watts=$12, presion_agua=$13, descripcion_falla=$14,
                    datos_iniciales_admin=$15
                 WHERE id=$16 AND intervenida_por_tecnico = FALSE`,
                [b.nombreCliente, b.correo, b.rfc, b.telefono, vacioANull(b.tecnicoAsignado),
                 vacioANull(b.tipo), vacioANull(b.marca), vacioANull(b.modelo), vacioANull(b.serie),
                 vacioANull(b.voltaje), vacioANull(b.amperaje), vacioANull(b.watts),
                 vacioANull(b.presion), vacioANull(b.fallaReportada), snapshotAdmin, ordenId]
            );
            if (upd.rowCount === 0) throw new Error('La orden ya fue trabajada por el técnico');

            await client.query('DELETE FROM ordenes_servicio_tipos_servicio WHERE id_orden_servicio=$1', [ordenId]);
            for (const tipo of tipos) {
                await client.query(
                    'INSERT INTO ordenes_servicio_tipos_servicio (id_orden_servicio, id_tipo_servicio) VALUES ($1, $2)',
                    [ordenId, tipo]
                );
            }
        });

        res.redirect(`/orden/${ordenId}`);
    } catch (err) {
        console.log("Error /orden/:id/editar (POST):", err.stack);
        res.redirect(`/orden/${req.params.id}`);
    }
});

app.post("/orden/:id/eliminar", async (req, res) => {
    if (!req.session.user || req.session.role !== 1) {
        req.session.error = 'No tienes permisos';
        return res.redirect("/");
    }
    try {
        const ordenId = parseInt(req.params.id);
        const { error } = await cargarOrdenEditable(ordenId);
        if (error) return res.redirect(error === 'no-existe' ? "/historial" : `/orden/${ordenId}`);

        await transaction(async (client) => {
            await client.query('DELETE FROM ordenes_archivos WHERE id_orden_servicio=$1', [ordenId]);
            await client.query('DELETE FROM ordenes_servicio_tipos_servicio WHERE id_orden_servicio=$1', [ordenId]);
            await client.query('DELETE FROM piezas_danadas WHERE id_orden_servicio=$1', [ordenId]);
            const del = await client.query(
                'DELETE FROM ordenes_servicio WHERE id=$1 AND intervenida_por_tecnico = FALSE',
                [ordenId]
            );
            if (del.rowCount === 0) throw new Error('La orden ya fue trabajada por el técnico');
        });

        // Los archivos se borran después de la transacción: si el DELETE falla,
        // la orden sigue viva y sus fotos también.
        fs.rmSync(path.join('public', 'uploads', 'ordenes', String(ordenId)), { recursive: true, force: true });

        res.redirect("/historial");
    } catch (err) {
        console.log("Error /orden/:id/eliminar:", err.stack);
        res.redirect(`/orden/${req.params.id}`);
    }
});

app.all("/crearHabitual", (req, res)=>{ //boton crear orden con cliente habitual en menuAdmin.ejs para clienteHabitual.ejs
     if (!req.session.user || req.session.role !== 1) {
    req.session.error = 'No tienes permisos';
    return res.redirect("/");
  }

    // Paginación
    const page = parseInt(req.query.page) || 1;
    const limit = PAGINATION_LIMIT;
    const offset = (page - 1) * limit;

    // Contar total de clientes
    db.query("SELECT COUNT(*) FROM clientes", (err, countResult) => {
        if(err){
            console.log("Error count clientes: "+ err.stack);
            return res.redirect("/");
        }
        const totalRecords = parseInt(countResult.rows[0].count);
        const totalPages = Math.ceil(totalRecords / limit);

        // Obtener clientes paginados
        db.query("SELECT id, nombre, rfc, email FROM clientes ORDER BY nombre ASC LIMIT $1 OFFSET $2", [limit, offset], (err, result) =>{
            if(err){
                console.log("Error query:", err.message);
            }else{
                res.render("clienteHabitual.ejs", {
                    clientes: result.rows,
                    size: result.rows.length,
                    currentPage: page,
                    totalPages: totalPages,
                    queryParams: ''
                });
            }
        });
    });
});

app.post("/buscarCliente", (req, res) => { //boton filtro /buscarCliente en clienteHabitual.ejs
     if (!req.session.user) {
    req.session.error = 'No estás autenticado';
    return res.redirect("/");
  }
    // El campo del formulario se llama "filtro" y llega como texto, no como lista:
    // con [0] solo se buscaba la primera letra y el filtro devolvia casi todo.
    let nombreEscrito = req.body.filtro || "";
    // Guardar filtro en sesión y redirigir
    req.session.filtroClientes = nombreEscrito;
    res.redirect("/nombreFiltrado?page=1");
});

app.get("/nombreFiltrado", (req, res) => {
    if (!req.session.user) {
        req.session.error = 'No estás autenticado';
        return res.redirect("/");
    }

    const filtro = req.session.filtroClientes;
    if (!filtro) {
        return res.redirect("/crearHabitual");
    }

    // Paginación
    const page = parseInt(req.query.page) || 1;
    const limit = PAGINATION_LIMIT;
    const offset = (page - 1) * limit;

    // Contar resultados filtrados
    db.query(`SELECT COUNT(*) FROM clientes WHERE nombre ILIKE $1 OR rfc ILIKE $1 OR email ILIKE $1 OR trim(id::text) LIKE $1`,
        [`%${String(filtro)}%`], (err, countResult) => {
            if (err) {
                console.log("Error count clientes filtrado: " + err.stack);
                return res.redirect("/crearHabitual");
            }
            const totalRecords = parseInt(countResult.rows[0].count);

            if (totalRecords === 0) {
                // Sin resultados, volver a lista completa con mensaje
                return res.redirect("/crearHabitual");
            }

            const totalPages = Math.ceil(totalRecords / limit);

            // Obtener resultados paginados
            db.query(`SELECT id, nombre, rfc, email FROM clientes WHERE nombre ILIKE $1 OR rfc ILIKE $1 OR email ILIKE $1 OR trim(id::text) LIKE $1 ORDER BY nombre ASC LIMIT $2 OFFSET $3`,
                [`%${String(filtro)}%`, limit, offset], (err, result) => {
                    if (err) {
                        console.log("Error clientes filtrado: " + err.stack);
                        return res.redirect("/crearHabitual");
                    }
                    res.render("nombreFiltrado.ejs", {
                        cliente: result.rows,
                        filtro: filtro,
                        size: result.rows.length,
                        currentPage: page,
                        totalPages: totalPages,
                        queryParams: ''
                    });
                });
        });
});

app.post("/usarCliente", (req, res)=>{ //boton para seleccionar cliente en clienteHabitual.ejs para clienteHabitualSelected.ejs
     if (!req.session.user) {
    req.session.error = 'No estás autenticado';
    return res.redirect("/");
  }
    let clienteSelected=req.body.clienteSelecButton;
    db.query("SELECT last_value + 1 AS mayor_folio FROM ordenes_servicio_id_seq", (err, result) =>{     //folio es "id" en base de datos tabla ordenes_servicio
        if(err){
            console.log("Error query:", err.message);
        }else{
            let nextFolio=result.rows[0].mayor_folio;

            db.query("SELECT s.id, id_cliente, calle_num_ext, colonia_localidad, codigo_postal, telefono, referencia_dir, ciudad, no_int, nombre, rfc, email FROM public.cliente_direccion s INNER JOIN clientes c ON (c.id=s.id_cliente) WHERE s.id_cliente=$1",[clienteSelected], (err, result) =>{ //seleccionar where id=id seleccionado de tablas clientes y cliente_direccion
            if(err){
                console.log("Error query:", err.message);
            }else{
                let arrayClienteSelected=result.rows;
                // Verificar si hay direcciones para este cliente
                if (arrayClienteSelected.length === 0) {
                    req.session.error = 'Este cliente no tiene direcciones registradas. Por favor agregue una dirección primero.';
                    return res.redirect("/crearHabitual");
                }
                let direccion=result.rows[0].id; //id de direccion tabla cliente_direccion
                let sizeSelectedUno=arrayClienteSelected.length; //numero de direcciones

                // Obtener lista de técnicos
                db.query("SELECT id, username FROM usuarios WHERE role=2 ORDER BY username", (err, tecnicos) =>{
                    if(err){
                        console.log("Error obteniendo técnicos: "+ err.stack);
                        return res.redirect("/");
                    }
                    res.render("clienteHabitualSelected.ejs", {
                        hoy: fechaHoy(),
                        nuevoFolio:nextFolio,
                        nuevoCliente:clienteSelected,
                        arrayClienteSelected:arrayClienteSelected,
                        sizeSelectedUno:sizeSelectedUno,
                        direccion:direccion,
                        tecnicos: tecnicos.rows
                    });
                });
            }
          });
        }
    });
});

app.post("/agregarDireccion", (req, res) => { //agregar nueva dirección a cliente habitual (SIN modificar cliente)
    if (!req.session.user) {
        req.session.error = 'No estás autenticado';
        return res.redirect("/");
    }
    const { idCliente, calle, numeroInterior, Colonia, cPostal, telefono, ciudad, referencia } = req.body;

    // Sin cliente o sin calle la direccion no sirve, y ensucia la lista que se
    // elige luego al crear una orden. Antes se guardaba en blanco sin avisar.
    if (!idCliente || !String(calle || '').trim()) {
        req.session.error = 'Falta el cliente o la calle de la direccion';
        return res.redirect('/crearHabitual');
    }

    // Convertir string vacío a null para referencia
    const referenciaFinal = referencia || null;

    // Solo insertar la nueva dirección (NO modifica datos del cliente)
    db.query(
        'INSERT INTO cliente_direccion (id_cliente, calle_num_ext, no_int, colonia_localidad, codigo_postal, telefono, ciudad, referencia_dir) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [idCliente, calle, numeroInterior, Colonia, cPostal, telefono, ciudad, referenciaFinal],
        (err) => {
            if (err) {
                console.log("Error al agregar dirección: " + err.stack);
                return res.redirect("/crearHabitual");
            }
            // Redirigir de vuelta con el cliente seleccionado
            res.send(`
                <form id="autoForm" action="/usarCliente" method="post">
                    <input type="hidden" name="clienteSelecButton" value="${idCliente}">
                </form>
                <script>document.getElementById('autoForm').submit();</script>
            `);
        }
    );
});

app.post("/direccionSele", (req, res)=>{ //boton para seleccionar cliente en clienteHabitual.ejs para clienteHabitualSelected.ejs
     if (!req.session.user) {
    req.session.error = 'No estás autenticado';
    return res.redirect("/");
  }
    let opcionPresionada = req.body.opcionPresionada;
    let clienteSelecButton=req.body.botonMaster; //id de direccion cliente
    let nuevoCliente=req.body.nuevoCliente;
    db.query("SELECT last_value + 1 AS mayor_folio FROM ordenes_servicio_id_seq", (err, result) =>{     //folio es "id" en base de datos tabla ordenes_servicio
        if(err){
            console.log("Error query:", err.message);
        }else{
            let nextFolio=result.rows[0].mayor_folio;
             db.query("SELECT s.id, id_cliente, calle_num_ext, colonia_localidad, codigo_postal, telefono, referencia_dir, ciudad, no_int, nombre, rfc, email FROM public.cliente_direccion s INNER JOIN clientes c ON (c.id=s.id_cliente) WHERE s.id_cliente=$1",[nuevoCliente], (err, result) =>{ //seleccionar where id=id seleccionado de tablas clientes y cliente_direccion
            if(err){
                console.log("Error query:", err.message);
            }else{
                let arrayClienteSelected=result.rows;
                // Sin direcciones, rows[0] es undefined y leerlo mataba el proceso entero.
                if (arrayClienteSelected.length === 0) {
                    req.session.error = "Este cliente no tiene direcciones registradas. Por favor agregue una direccion primero.";
                    return res.redirect("/crearHabitual");
                }
                let direccion=result.rows[0].id; //id de direccion tabla cliente_direccion
                let sizeSelectedUno=arrayClienteSelected.length; //numero de direcciones
                // Si el indice viene fuera de rango, caer en la primera direccion.
                let arrayClienteSelectedFinal=result.rows[opcionPresionada] || result.rows[0];

                // Obtener lista de técnicos
                db.query("SELECT id, username FROM usuarios WHERE role=2 ORDER BY username", (err, tecnicos) =>{
                    if(err){
                        console.log("Error obteniendo técnicos: "+ err.stack);
                        return res.redirect("/");
                    }
                    res.render("direccionSele.ejs", {
                        hoy: fechaHoy(),
                        nuevoFolio:nextFolio,
                        nuevoCliente:nuevoCliente,
                        arrayClienteSelected:arrayClienteSelected,
                        arrayClienteSelectedFinal:arrayClienteSelectedFinal,
                        sizeSelectedUno:sizeSelectedUno,
                        direccion:direccion,
                        tecnicos: tecnicos.rows
                    });
                });
            }
          });
        }
    });  
});

app.post("/guardarOrdenHabitual", (req, res) =>{ //boton guardar orden de clienteHabitualSelected.ejs
     if (!req.session.user) {
    req.session.error = 'No estás autenticado';
    return res.redirect("/");
  }
    let fecha= req.body.fecha;
    let esteFolio= req.body.nuevoFolio;
    esteFolio=parseInt(esteFolio);
    let estado= req.body.estado;
    let tecnicoAsignado= req.body.tecnicoAsignado;
    let cliente= req.body.idCliente;
    let idDireccion= req.body.idDireccion;
    let nombreCliente= req.body.nombreCliente;
    let correo= req.body.correo;
    let rfc= req.body.rfc;
    let telefono= req.body.telefono;

    // Sin cliente, direccion o tecnico la orden no se puede guardar, y el
    // INSERT fallaba con un 500 que no le dice nada a quien lo ve.
    if (!cliente || !idDireccion || !tecnicoAsignado) {
        req.session.error = 'Falta elegir el cliente, la dirección o el técnico';
        return res.redirect("/menuAdmin");
    }

    // Campos técnicos opcionales
    let checkSelected = req.body.checkBox || [];
    let id_tipo_equipo = req.body.tipo || null;
    let id_marca = req.body.marca || null;
    let modelo = req.body.modelo || null;
    let serie = req.body.serie || null;
    let volts = req.body.voltaje || null;
    let amperes = req.body.amperaje || null;
    let watts = req.body.watts || null;
    let presion_agua = req.body.presion || null;
    let descripcion_falla = req.body.fallaReportada || null;


    // Crear snapshot de datos iniciales del admin
    const snapshotAdmin = JSON.stringify({
        tipos_servicio: checkSelected,
        id_tipo_equipo, id_marca, modelo, serie,
        volts, amperes, watts, presion_agua,
        descripcion_falla
    });

    // Insertar orden con campos técnicos opcionales + snapshot
    // create_at va explicito: el servidor corre en UTC y la columna guarda solo
    // el dia, asi que a partir de las 6 de la tarde en Mexico el valor por
    // defecto saltaba al dia siguiente.
    db.query(`INSERT INTO ordenes_servicio (create_at, id_cliente, id_cliente_direccion, estado, cliente_nombre, cliente_email, cliente_rfc, cliente_telefono, id_usu_tecnico, id_tipo_equipo, id_marca, modelo, serie, volts, amperes, watts, presion_agua, descripcion_falla, datos_iniciales_admin) VALUES ((now() AT TIME ZONE 'America/Mexico_City')::date, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) RETURNING id`,
        [cliente, idDireccion, estado, nombreCliente, correo, rfc, telefono, tecnicoAsignado, id_tipo_equipo, id_marca, modelo, serie, volts, amperes, watts, presion_agua, descripcion_falla, snapshotAdmin],
        (err, resultOrden) =>{
            if(err){
                console.log("Error query:", err.message);
                return res.status(500).send("Error al crear orden");
            }
            const ordenId = resultOrden.rows[0].id;
            console.log("Listo db ordenes_servicio con snapshot! ID:", ordenId);

            // Insertar tipos de servicio si se seleccionaron
            if (checkSelected.length > 0) {
                let insertCount = 0;
                checkSelected.forEach(tipoServicio => {
                    db.query(`INSERT INTO ordenes_servicio_tipos_servicio (id_orden_servicio, id_tipo_servicio) VALUES ($1, $2)`,
                        [ordenId, tipoServicio],
                        (err) => {
                            if(err) console.log("Error tipos servicio:", err.message);
                            insertCount++;
                            if (insertCount === checkSelected.length) {
                                res.redirect("/menuAdmin");
                            }
                        }
                    );
                });
            } else {
                res.redirect("/menuAdmin");
            }
        }
    );
});

app.post("/crear", (req, res) =>{ //boton crear orden con nuevo cliente (de menuAdmin.ejs)
     if (!req.session.user || req.session.role !== 1) {
    req.session.error = 'No tienes permisos';
    return res.redirect("/");
  }
    db.query("SELECT last_value + 1 AS mayor_folio FROM ordenes_servicio_id_seq", (err, result) =>{     //folio es "id" en base de datos tabla ordenes_servicio
        if(err){
            console.log("Error query:", err.message);
        }else{
            let nextFolio=result.rows[0].mayor_folio;
            // Obtener lista de técnicos
            db.query("SELECT id, username FROM usuarios WHERE role=2 ORDER BY username", (err, result) =>{
                if(err){
                    console.log("Error obteniendo técnicos: "+ err.stack);
                    return res.redirect("/");
                }
                res.render("pagina1.ejs", {
                    hoy: fechaHoy(),
                    nuevoFolio:nextFolio,
                    tecnicos: result.rows
                });
            });
        }
    });
});

// Plantilla imprimible de la orden (POST) — captura el estado actual del formulario sin guardar en BD.
// Usado por los formularios de creación de orden (cliente nuevo / cliente habitual).
app.post("/imprimir-orden", async (req, res) => {
    if (!req.session.user || req.session.role !== 1) {
        req.session.error = 'No tienes permisos';
        return res.redirect("/");
    }

    const b = req.body;
    const data = {
        nombreCliente: b.nombreCliente || '',
        correo:        b.correo || '',
        rfc:           b.rfc || '',
        calle:         b.calle || '',
        numeroInterior:b.numeroInterior || '',
        colonia:       b.colonia || b.Colonia || '',
        cPostal:       b.cPostal || '',
        telefono:      b.telefono || '',
        ciudad:        b.ciudad || '',
        referencia:    b.referenciaDireccion || b.referencia || '',
        folio:         b.nuevoFolio || '',
        fecha:         b.valorLabel || '',
        estado:        b.estado || 'Abierto',
        tipo:          b.tipo || '',
        marca:         b.marca || '',
        modelo:        b.modelo || '',
        serie:         b.serie || '',
        voltaje:       b.voltaje || '',
        amperaje:      b.amperaje || '',
        watts:         b.watts || '',
        presion:       b.presion || '',
        fallaReportada:b.fallaReportada || '',
        trabajoRealizado: '',
        comentarios:    '',
        razonNoCompletado: '',
        piezasEnEspera: '',
        refacciones:   [],
        tipoServicios: Array.isArray(b['checkBox[]']) ? b['checkBox[]']
                       : Array.isArray(b.checkBox)   ? b.checkBox
                       : (b.checkBox ? [b.checkBox] : [])
    };

    // Lookup nombre del técnico si viene un id
    let tecnicoNombre = '';
    if (b.tecnicoAsignado) {
        try {
            const r = await db.query(
                `SELECT COALESCE(NULLIF(TRIM(CONCAT_WS(' ', firstname, lastname)), ''), username) AS nombre
                 FROM usuarios WHERE id = $1`,
                [b.tecnicoAsignado]
            );
            if (r.rows.length > 0) tecnicoNombre = r.rows[0].nombre;
        } catch (e) { /* dejar vacío si falla */ }
    }
    data.tecnicoNombre = tecnicoNombre;

    res.render("imprimirOrden.ejs", { data });
});

// Plantilla imprimible de una orden EXISTENTE (GET por id) — usado desde el detalle de la orden
// para imprimir cuando aún no se completa (Abierto o en_seguimiento).
app.get("/imprimir-orden/:id", async (req, res) => {
    if (!req.session.user) {
        req.session.error = 'No estás autenticado';
        return res.redirect("/");
    }
    if (!await puedeVerLaOrden(req, req.params.id)) return res.status(403).send("Esta orden no es tuya.");

    try {
        const ordenId = parseInt(req.params.id);
        if (!ordenId) return res.redirect("/");

        const ordenResult = await db.query(`
            SELECT
                o.id AS folio,
                TO_CHAR(o.create_at, 'DD-MM-YYYY') AS fecha_creacion,
                o.estado,
                o.cliente_nombre, o.cliente_email, o.cliente_rfc, o.cliente_telefono,
                o.descripcion_falla, o.trabajo_realizado, o.comentarios,
                o.modelo, o.serie, o.volts, o.amperes, o.watts, o.presion_agua,
                o.razon_no_completado, o.piezas_en_espera,
                te.nombre AS tipo_equipo_nombre,
                m.nombre  AS marca_nombre,
                cd.calle_num_ext, cd.no_int, cd.colonia_localidad, cd.codigo_postal, cd.ciudad, cd.referencia_dir,
                COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.firstname, u.lastname)), ''), u.username) AS tecnico_nombre
            FROM ordenes_servicio o
            LEFT JOIN tipos_equipo te    ON o.id_tipo_equipo = te.id
            LEFT JOIN marcas       m     ON o.id_marca = m.id
            LEFT JOIN cliente_direccion cd ON o.id_cliente_direccion = cd.id
            LEFT JOIN usuarios     u     ON u.id = o.id_usu_tecnico
            WHERE o.id = $1
        `, [ordenId]);

        if (ordenResult.rows.length === 0) return res.redirect("/");
        const o = ordenResult.rows[0];

        const [tiposRes, refRes] = await Promise.all([
            db.query(
                `SELECT id_tipo_servicio AS id
                 FROM ordenes_servicio_tipos_servicio
                 WHERE id_orden_servicio = $1`,
                [ordenId]
            ),
            db.query(
                `SELECT no_parte, cantidad, descripcion, marca
                 FROM piezas_danadas
                 WHERE id_orden_servicio = $1`,
                [ordenId]
            )
        ]);

        const data = {
            folio:           o.folio,
            fecha:           o.fecha_creacion,
            estado:          o.estado,
            nombreCliente:   o.cliente_nombre || '',
            correo:          o.cliente_email || '',
            rfc:             o.cliente_rfc || '',
            telefono:        o.cliente_telefono || '',
            calle:           o.calle_num_ext || '',
            numeroInterior:  o.no_int || '',
            colonia:         o.colonia_localidad || '',
            cPostal:         o.codigo_postal || '',
            ciudad:          o.ciudad || '',
            referencia:      o.referencia_dir || '',
            tipo:            '',
            marca:           '',
            tipoNombre:      o.tipo_equipo_nombre || '',
            marcaNombre:     o.marca_nombre || '',
            modelo:          o.modelo || '',
            serie:           o.serie || '',
            voltaje:         o.volts || '',
            amperaje:        o.amperes || '',
            watts:           o.watts || '',
            presion:         o.presion_agua || '',
            fallaReportada:  o.descripcion_falla || '',
            trabajoRealizado:o.trabajo_realizado || '',
            comentarios:     o.comentarios || '',
            razonNoCompletado: o.razon_no_completado || '',
            piezasEnEspera:    o.piezas_en_espera || '',
            tipoServicios:   tiposRes.rows.map(r => String(r.id)),
            refacciones:     refRes.rows,
            tecnicoNombre:   o.tecnico_nombre || ''
        };

        res.render("imprimirOrden.ejs", { data });
    } catch (err) {
        console.log("Error /imprimir-orden/:id:", err.stack);
        res.redirect("/");
    }
});

app.post("/guardarOrden", (req, res) =>{ //boton guardar orden de cliente nuevo (de pagina1.ejs) para enviar datos a tablas: clientes, ordenes_servicio, cliente_direccion
    if (!req.session.user) {
    req.session.error = 'No estás autenticado';
    return res.redirect("/");
  }
    let nombreCliente= req.body.nombreCliente;
    let correo= req.body.correo;
    let rfc= req.body.rfc;
    let calle= req.body.calle;
    let numeroInterior= req.body.numeroInterior;
    let colonia= req.body.colonia;
    let cPostal= req.body.cPostal;
    let telefono= req.body.telefono;
    let ciudad= req.body.ciudad;
    let referencia= req.body.referenciaDireccion || null;
    let fecha= req.body.fecha;
    let esteFolio= req.body.nuevoFolio;
    esteFolio=parseInt(esteFolio);
    let estado= req.body.estado;
    let tecnicoAsignado= req.body.tecnicoAsignado;

    // Un cliente nuevo necesita al menos nombre y calle, y la orden un tecnico.
    // Antes faltaba cualquiera de los tres y salia un 500 sin explicacion.
    if (!String(nombreCliente || '').trim() || !String(calle || '').trim() || !tecnicoAsignado) {
        req.session.error = 'Falta el nombre del cliente, la calle o el técnico asignado';
        return res.redirect("/menuAdmin");
    }

    // Campos técnicos opcionales
    let checkSelected = req.body.checkBox || [];
    let id_tipo_equipo = req.body.tipo || null;
    let id_marca = req.body.marca || null;
    let modelo = req.body.modelo || null;
    let serie = req.body.serie || null;
    let volts = req.body.voltaje || null;
    let amperes = req.body.amperaje || null;
    let watts = req.body.watts || null;
    let presion_agua = req.body.presion || null;
    let descripcion_falla = req.body.fallaReportada || null;

    // Crear snapshot de datos iniciales del admin
    const snapshotAdmin = JSON.stringify({
        tipos_servicio: checkSelected,
        id_tipo_equipo, id_marca, modelo, serie,
        volts, amperes, watts, presion_agua,
        descripcion_falla
    });

    // PASO 1: Insertar cliente y obtener el ID real generado
    db.query(`INSERT INTO clientes (nombre, rfc, email) VALUES ($1, $2, $3) RETURNING id`,
        [nombreCliente, rfc, correo],
        (err, resultCliente) =>{
            if(err){
                console.log("Error query:", err.message);
                return res.status(500).send("Error al crear cliente");
            }

            const nuevoIdCliente = resultCliente.rows[0].id;

            // PASO 2: Insertar dirección del cliente y obtener su ID
            db.query(`INSERT INTO cliente_direccion (id_cliente, calle_num_ext, colonia_localidad, codigo_postal, telefono, referencia_dir, ciudad, no_int) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
                [nuevoIdCliente, calle, colonia, cPostal, telefono, referencia, ciudad, numeroInterior],
                (err, resultDireccion) =>{
                    if(err){
                        console.log("Error query:", err.message);
                        return res.status(500).send("Error al crear dirección");
                    }

                    const nuevoDireccionId = resultDireccion.rows[0].id;

                    // PASO 3: Insertar orden con dirección asociada
                    db.query(`INSERT INTO ordenes_servicio (create_at, id_cliente, id_cliente_direccion, fecha_servicio, estado, cliente_nombre, cliente_email, cliente_rfc, cliente_telefono, id_usu_tecnico, id_tipo_equipo, id_marca, modelo, serie, volts, amperes, watts, presion_agua, descripcion_falla, datos_iniciales_admin) VALUES ((now() AT TIME ZONE 'America/Mexico_City')::date, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) RETURNING id`,
                        [nuevoIdCliente, nuevoDireccionId, fecha, estado, nombreCliente, correo, rfc, telefono, tecnicoAsignado, id_tipo_equipo, id_marca, modelo, serie, volts, amperes, watts, presion_agua, descripcion_falla, snapshotAdmin],
                        (err, resultOrden) =>{
                            if(err){
                                console.log("Error query:", err.message);
                                return res.status(500).send("Error al crear orden");
                            }
                            const ordenId = resultOrden.rows[0].id;
                            console.log("Listo db ordenes_servicio! ID:", ordenId);

                            // PASO 4: Insertar tipos de servicio si se seleccionaron
                            if (checkSelected.length > 0) {
                                let insertCount = 0;
                                checkSelected.forEach(tipoServicio => {
                                    db.query(`INSERT INTO ordenes_servicio_tipos_servicio (id_orden_servicio, id_tipo_servicio) VALUES ($1, $2)`,
                                        [ordenId, tipoServicio],
                                        (err) => {
                                            if(err) console.log("Error tipos servicio:", err.message);
                                            insertCount++;
                                            if (insertCount === checkSelected.length) {
                                                res.redirect("/menuAdmin");
                                            }
                                        }
                                    );
                                });
                            } else {
                                res.redirect("/menuAdmin");
                            }
                        }
                    );
                }
            );
        }
    );
});

app.post("/seguimiento", (req, res) =>{ //Boton para seleccionar orden en sesion tecnico
     if (!req.session.user || req.session.role !== 2) {
    req.session.error = 'No tienes permisos';
    return res.redirect("/");
  }
    let usuario=req.body.usuario;
    // Sin try/catch, un dato mal formado aqui no daba error: mataba el proceso entero.
    let clienteSeleccionado;
    try {
        clienteSeleccionado = JSON.parse(req.body.seguimiento);
    } catch {
        return res.redirect("/");
    }
    const ordenId = clienteSeleccionado.id;

    // Cargar datos de la orden
    db.query("SELECT * FROM ordenes_servicio WHERE id=$1", [ordenId], (err, ordenResult)=>{
        if(err){
            console.log("Error obteniendo orden:", err.stack);
            return res.redirect("/");
        }
        const orden = ordenResult.rows[0];
        // Si la orden no existe, rows[0] es undefined y leerlo mas abajo tumba la app.
        if (!orden) return res.redirect("/");

        // Cargar tipos de servicio seleccionados para esta orden
        db.query("SELECT id_tipo_servicio FROM ordenes_servicio_tipos_servicio WHERE id_orden_servicio=$1", [ordenId], (err, tiposResult)=>{
            if(err) console.log("Error tipos servicio:", err.message);

            const tiposSeleccionados = tiposResult ? tiposResult.rows.map(t => t.id_tipo_servicio) : [];

            // Guardar en sesión y redirect
            req.session.pagina2Data = {
                usuario: usuario,
                folio: ordenId,
                clienteActual: clienteSeleccionado.nombre,
                idCliente: orden.id_cliente,
                create_at: clienteSeleccionado.create_at,
                orden: orden,
                tiposSeleccionados: tiposSeleccionados
            };
            res.redirect("/pagina2");
        });
    });
});

app.get("/pagina2", (req, res) => {
    if (!req.session.user || !req.session.pagina2Data) {
        req.session.error = 'Sesión inválida';
        return res.redirect("/");
    }
    const data = req.session.pagina2Data;
    req.session.pagina2Data = null; // Limpiar después de usar
    res.render("pagina2.ejs", data);
});

app.post("/verCambios", (req, res)=>{ // Ver comparación datos admin vs técnico
     if (!req.session.user || req.session.role !== 1) {
    req.session.error = 'No tienes permisos';
    return res.redirect("/");
  }
    const ordenId = req.body.ordenId;

    // Cargar orden actual con todos los datos
    db.query("SELECT *, id as folio FROM ordenes_servicio WHERE id=$1", [ordenId], (err, ordenResult)=>{
        if(err){
            console.log("Error obteniendo orden:", err.stack);
            return res.redirect("/historial");
        }
        const orden = ordenResult.rows[0];
        // Si la orden no existe, rows[0] es undefined y leerlo mas abajo tumba la app.
        if (!orden) return res.redirect("/historial");

        // Cargar tipos de servicio actuales
        db.query("SELECT id_tipo_servicio FROM ordenes_servicio_tipos_servicio WHERE id_orden_servicio=$1", [ordenId], (err, tiposResult)=>{
            if(err) console.log("Error tipos servicio:", err.message);

            const tiposActuales = tiposResult ? tiposResult.rows.map(t => t.id_tipo_servicio) : [];

            // Un dato mal formado aqui tumbaba el proceso entero, no daba error.
            let datosIniciales = null;
            try {
                if (orden.datos_iniciales_admin) datosIniciales = JSON.parse(orden.datos_iniciales_admin);
            } catch {
                console.log("datos_iniciales_admin ilegible en la orden " + ordenId);
            }

            // Historial de ediciones del tecnico, de la mas reciente a la mas vieja.
            db.query(`SELECT h.campo_modificado, h.valor_anterior, h.valor_nuevo,
                             TO_CHAR(h.fecha AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City', 'DD-MM-YYYY HH24:MI') AS fecha,
                             COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.firstname, u.lastname)), ''), u.username, 'Desconocido') AS autor
                      FROM ordenes_historial_cambios h
                      LEFT JOIN usuarios u ON u.id = h.id_usuario
                      WHERE h.id_orden_servicio = $1
                      ORDER BY h.id DESC`, [ordenId], (errHist, histResult) => {
                if (errHist) console.log("Error leyendo el historial:", errHist.message);

                req.session.comparacionData = {
                    orden: orden,
                    datosIniciales: datosIniciales,
                    tiposActuales: tiposActuales,
                    historial: histResult?.rows || [],
                    edicionesTecnico: orden.ediciones_tecnico || 0
                };
                res.redirect("/comparacionCambios");
            });
        });
    });
});

app.get("/comparacionCambios", (req, res) => {
    if (!req.session.user || !req.session.comparacionData) {
        req.session.error = 'Sesión inválida';
        return res.redirect("/");
    }
    const data = req.session.comparacionData;
    req.session.comparacionData = null;
    res.render("comparacionCambios.ejs", data);
});

app.post("/pagina3", (req, res)=>{ //boton en pagina2.ejs para ir a pagina 3  
     if (!req.session.user) {
    req.session.error = 'No estás autenticado';
    return res.redirect("/");
  }
    let create_at= req.body.create_at;
    let idCliente=req.body.idCliente;
    let clienteActual= req.body.clienteActual;
    let folio=req.body.folio;
    let checkSelected=req.body.checkBox;
    if (checkSelected== null) {
         checkSelected=["7"]; //si tecnico no selecciona check box en automatico se elgirá "otro" = 7
    } 
    let tipo=req.body.tipo;
    let marca=req.body.marca;
    let modelo=req.body.modelo;
    let serie=req.body.serie;
    let voltaje=req.body.voltaje;
    let amperaje=req.body.amperaje;
    let watts=req.body.watts;
    let presion=req.body.presion;
    let encargado=req.body.encargado;
    let fallas=req.body.fallas;
    let descripcion=req.body.descripcion;

    // Guardar datos del equipo ANTES de ir a pagina3
    // Primero eliminar tipos de servicio anteriores
    db.query(`DELETE FROM ordenes_servicio_tipos_servicio WHERE id_orden_servicio=$1`, [folio], (err) => {
        if(err) console.log("Error limpiando tipos servicio:", err.message);

        // Insertar nuevos tipos de servicio
        if (checkSelected && checkSelected.length > 0) {
            let insertCount = 0;
            checkSelected.forEach(tipo => {
                db.query(`INSERT INTO ordenes_servicio_tipos_servicio (id_orden_servicio, id_tipo_servicio) VALUES ($1, $2)`,
                    [folio, tipo],
                    (err) => {
                        if(err) console.log("Error guardando tipo servicio:", err.message);
                        insertCount++;
                    }
                );
            });
        }
    });

    // Actualizar datos del equipo
    db.query(`UPDATE ordenes_servicio SET
        id_tipo_equipo=$1, id_marca=$2, modelo=$3, serie=$4,
        volts=$5, amperes=$6, watts=$7, presion_agua=$8, descripcion_falla=$9
        ${marcarIntervencionTecnico(req)}
        WHERE id=$10`,
        [tipo || null, marca || null, modelo || null, serie || null,
         voltaje || null, amperaje || null, watts || null, presion || null, fallas || null, folio],
        (err) => {
            if(err) {
                console.log("Error guardando equipo:", err.message);
            }
        }
    );

    req.session.pagina3Data = {
        create_at:create_at,
        idCliente:idCliente,
        clienteActual:clienteActual,
        folio:folio,
        checkSelectedo:checkSelected,
        tipo:tipo,
        marca:marca,
        modelo:modelo,
        serie:serie,
        voltaje:voltaje,
        amperaje:amperaje,
        watts:watts,
        presion:presion,
        encargado:encargado,
        fallas:fallas,
        descripcion:descripcion
    };
    res.redirect("/pagina3");
});

app.get("/pagina3", (req, res) => {
    if (!req.session.user || !req.session.pagina3Data) {
        req.session.error = 'Sesión inválida';
        return res.redirect("/");
    }
    const data = req.session.pagina3Data;
    req.session.pagina3Data = null;
    // Cuantas fotos tiene ya la orden: con una basta para poder completarla.
    db.query("SELECT count(*)::int AS n FROM ordenes_archivos WHERE id_orden_servicio=$1 AND tipo='foto'", [data.folio], (err, r) => {
        res.render("pagina3.ejs", { ...data, fotosPrevias: (!err && r.rows[0]?.n) || 0 });
    });
});

app.post("/enviarOrden", upload.array('archivos', 10), (req, res)=>{ // Permite hasta 10 archivos (fotos/videos)
     if (!req.session.user) {
    req.session.error = 'No estás autenticado';
    return res.redirect("/");
  }
    // Los archivos ya están guardados en disco por multer
    const archivosSubidos = req.files || [];
    // Como estaba la orden antes de guardar; lo llena actualizarOrden().
    let valoresPrevios = null;
    let create_at=req.body.create_at;
    let hoy=fechaHoyISO();
    let idCliente=req.body.idCliente;
    let clienteActual=req.body.clienteActual;

    // Validación crítica
    if (!idCliente || idCliente === '' || idCliente === 'undefined') {
        console.log("Error: idCliente vacio o undefined");
        return res.status(400).send("Error: ID de cliente no proporcionado. Por favor, vuelve a seleccionar la orden desde el historial.");
    }
    let folio=req.body.folio;
    // Si no viene ningun tipo de servicio marcado, el formulario no manda el campo.
    // Sin el [] esto revienta con un 500 y el tecnico pierde todo lo que escribio.
    const checkSelectedA=req.body.checkSelectedo || [];
    let id_tipo_equipo=req.body.tipo=== "" ? null : req.body.tipo;
    let id_marca=req.body.marca=== "" ? null : req.body.marca;
    let modelo=req.body.modelo=== "" ? null : req.body.modelo;
    let serie=req.body.serie;
    let volts=req.body.voltaje=== "" ? null : req.body.voltaje;
    let amperes=req.body.amperaje=== "" ? null : req.body.amperaje;
    let watts=req.body.watts=== "" ? null : req.body.watts;
    let presion_agua=req.body.presion=== "" ? null : req.body.presion;
    let encargado=req.body.encargado;
    let descripcion_falla=req.body.fallas;
    let trabajo_realizado=req.body.descripcion;
    let comentarios=req.body.comentarios;
    let estado= req.body.estadoOrden || "completada"; //completada, Abierto o en_seguimiento
    let razon_no_completado = req.body.razonNoCompletado || null;
    let piezas_en_espera = req.body.piezasEnEspera || null;
    let sizeCheckbox=checkSelectedA.length;
     const partesUtilizadas = req.body.partesUtilizadas;
     let partesUtilizadasSize;
    if(partesUtilizadas===undefined){
    partesUtilizadasSize=0;
    }else{
    partesUtilizadasSize=partesUtilizadas.length;
    }

    // Primero eliminar tipos de servicio anteriores (evita duplicados)
    db.query(`DELETE FROM ordenes_servicio_tipos_servicio WHERE id_orden_servicio=$1`, [folio], (err) => {
        if(err) console.log("Error limpiando tipos servicio:", err.message);

        // Insertar tipos de servicio Y esperar a que terminen
        let tiposInsertados = 0;
        const insertarTipos = () => {
            for(let i=0; i < sizeCheckbox; i++){
                db.query(`INSERT INTO ordenes_servicio_tipos_servicio (id_orden_servicio, id_tipo_servicio) VALUES ($1, $2)`,
                    [folio, checkSelectedA[i]],
                    (err) => {
                        if(err) console.log("Error tipos servicio:", err.stack);

                        tiposInsertados++;
                        if(tiposInsertados === sizeCheckbox) {
                            actualizarOrden();
                        }
                    }
                );
            }
        };

        if(sizeCheckbox > 0) {
            insertarTipos();
        } else {
            actualizarOrden();
        }
    });

    function actualizarOrden() {
        // Como estaba la orden antes de esta pasada: hace falta para el tope de
        // ediciones y para poder decir despues que fue lo que cambio.
        db.query(`SELECT estado, intervenida_por_tecnico, ediciones_tecnico, id_tipo_equipo,
                         id_marca, modelo, serie, descripcion_falla, volts, amperes, watts,
                         presion_agua, trabajo_realizado, comentarios, razon_no_completado,
                         piezas_en_espera, TO_CHAR(fecha_servicio, 'YYYY-MM-DD') AS fecha_servicio
                  FROM ordenes_servicio WHERE id=$1`, [folio], (errPrevio, resPrevio) => {
            if (errPrevio) console.log("Error leyendo la orden previa:", errPrevio.message);
            valoresPrevios = resPrevio?.rows[0] || null;

            // El tope solo aplica al tecnico y solo si ya habia guardado antes.
            if (req.session.role === 2 && valoresPrevios && valoresPrevios.intervenida_por_tecnico
                && (valoresPrevios.ediciones_tecnico || 0) >= MAX_EDICIONES_TECNICO) {
                return res.status(400).send(`Esta orden ya se edito ${MAX_EDICIONES_TECNICO} veces, que es el maximo. Pide al administrador que la revise.`);
            }

            // Una orden no se da por completada sin evidencia del trabajo: al menos una
            // foto, contando las que ya tenga de visitas anteriores. En seguimiento no
            // se exige, porque el trabajo todavia no termina.
            if (estado !== "completada") return guardarOrden();
            const fotosNuevas = archivosSubidos.filter(a => !/\.(mp4|mov|avi|webm|3gp)$/i.test(a.filename)).length;
            if (fotosNuevas > 0) return guardarOrden();
            db.query("SELECT count(*)::int AS n FROM ordenes_archivos WHERE id_orden_servicio=$1 AND tipo='foto'", [folio], (errFotos, resFotos) => {
                if (!errFotos && (resFotos.rows[0]?.n || 0) > 0) return guardarOrden();
                res.status(400).send("Agrega al menos una foto del trabajo antes de dar la orden por completada.");
            });
        });
    }

    function guardarOrden() {
        // Si el estado es "completada", NO sobrescribir razon_no_completado ni piezas_en_espera
        // para preservar el historial de seguimiento previo
        let updateQuery, updateValues;

        if (estado === 'en_seguimiento') {
            // Actualizar TODO, incluyendo razón y piezas
            updateQuery = `UPDATE ordenes_servicio SET id_tipo_equipo=$1, id_marca=$2, modelo=$3, serie=$4, descripcion_falla=$5, volts=$6, amperes=$7, watts=$8,
                presion_agua=$9, trabajo_realizado=$10, comentarios=$11, fecha_servicio=$12, estado=$13, razon_no_completado=$14, piezas_en_espera=$15
                ${marcarIntervencionTecnico(req)} WHERE id=$16`;
            updateValues = [id_tipo_equipo, id_marca, modelo, serie, descripcion_falla, volts, amperes, watts, presion_agua, trabajo_realizado, comentarios, hoy, estado, razon_no_completado, piezas_en_espera, folio];
        } else {
            // Si es "completada", NO tocar razon_no_completado ni piezas_en_espera (preservar historial)
            updateQuery = `UPDATE ordenes_servicio SET id_tipo_equipo=$1, id_marca=$2, modelo=$3, serie=$4, descripcion_falla=$5, volts=$6, amperes=$7, watts=$8,
                presion_agua=$9, trabajo_realizado=$10, comentarios=$11, fecha_servicio=$12, estado=$13
                ${marcarIntervencionTecnico(req)} WHERE id=$14`;
            updateValues = [id_tipo_equipo, id_marca, modelo, serie, descripcion_falla, volts, amperes, watts, presion_agua, trabajo_realizado, comentarios, hoy, estado, folio];
        }

        db.query(updateQuery, updateValues, (err, result) =>{ 
            if(err){
            console.log("Error query:", err.message);  
        }else{
            // Dejar constancia de que cambio en esta edicion. razon_no_completado y
            // piezas_en_espera solo se tocan en seguimiento, asi que fuera de ahi se
            // comparan contra si mismas para no inventar cambios.
            if (valoresPrevios) {
                registrarEdicion(folio, req.session.userId, valoresPrevios, {
                    id_tipo_equipo, id_marca, modelo, serie, descripcion_falla, volts,
                    amperes, watts, presion_agua, trabajo_realizado, comentarios, estado,
                    razon_no_completado: estado === 'en_seguimiento' ? razon_no_completado : valoresPrevios.razon_no_completado,
                    piezas_en_espera:    estado === 'en_seguimiento' ? piezas_en_espera    : valoresPrevios.piezas_en_espera,
                    fecha_servicio: hoy
                });
            }
        }

        // Guardar archivos (fotos/videos) en tabla ordenes_archivos
        if (archivosSubidos.length > 0) {
            archivosSubidos.forEach((archivo, index) => {
                // Determinar tipo (foto o video)
                const esVideo = /\.(mp4|mov|avi|webm)$/i.test(archivo.filename);
                const tipo = esVideo ? 'video' : 'foto';

                // Ruta relativa desde public/
                const rutaRelativa = path.join('uploads', 'ordenes', folio.toString(), archivo.filename);

                db.query(
                    `INSERT INTO ordenes_archivos (id_orden_servicio, tipo, ruta, nombre_original, orden) VALUES ($1, $2, $3, $4, $5)`,
                    [folio, tipo, rutaRelativa, archivo.originalname, index + 1],
                    (err, result) => {
                        if (err) {
                            console.log("Error guardar archivo:", err.message);
                        }
                    }
                );
            });
        }

        if(partesUtilizadasSize===0){
             db.query(`INSERT INTO piezas_danadas (id_orden_servicio, no_parte, cantidad, descripcion, marca) VALUES ($1, $2, $3, $4, $5)`,
             [folio, null, null, null, null],
             (err, result) =>{
                    if(err){
                          console.log("Error insert piezas:", err.message);
                    }
               });
        }else{
        for(let i=0; i < partesUtilizadasSize; i++){
            const parte = partesUtilizadas[i];
            if (!parte || !parte.numero) continue; // Saltar si no hay número de parte

            const marcaFinal = parte.marca === 'Otro' ? parte.otraMarca : (parte.marca || null);
            const cantidadFinal = parte.repuesto || 1; // Default 1 si está vacío

            db.query(`INSERT INTO piezas_danadas (id_orden_servicio, no_parte, cantidad, descripcion, marca) VALUES ($1, $2, $3, $4, $5)`,
             [folio, parte.numero, cantidadFinal, parte.descripcion || null, marcaFinal],
             (err, result) =>{
                    if(err){
                          console.log("Error insert piezas:", err.message);
                    }
               });
             }
        }

        // Registrar/actualizar máquina con las piezas instaladas
        registrarMaquina(folio, serie, idCliente, id_tipo_equipo, id_marca, modelo, volts, amperes, watts, presion_agua, checkSelectedA, descripcion_falla).catch(err => {
            console.error('Error registrando máquina (no bloquea flujo):', err);
        });

        //query para tomar email de tabla clientes, telefono de tabla clientes_direccion, y datos de variables anteriores para creacion de pdf
        db.query("SELECT telefono, email FROM public.clientes s INNER JOIN cliente_direccion c ON (c.id_cliente=s.id) WHERE s.id=$1", [idCliente], (err, result) =>{
            if(err){
                console.log("hubo un error en ultimo request Join "+ err.stack);
            }else{
                // Transformar piezas al formato del PDF
                const piezasParaPDF = (partesUtilizadas && partesUtilizadas.length > 0)
                    ? partesUtilizadas
                        .filter(p => p && p.numero)
                        .map(p => ({
                            no_parte: p.numero,
                            cantidad: p.repuesto || 1,
                            descripcion: p.descripcion || null,
                            marca: p.marca === 'Otro' ? p.otraMarca : (p.marca || null)
                        }))
                    : [];

                // El INNER JOIN no devuelve nada si el cliente no tiene direccion:
                // sin esto se perdia todo el trabajo del tecnico al cerrar.
                let telefono=result.rows[0]?.telefono || "";
                let email=result.rows[0]?.email || "";

                // Rutas de firmas específicas de esta orden SEGÚN EL ESTADO
                const sufijo = estado === 'en_seguimiento' ? '_seguimiento' : '';
                const firmaTecnicoPath = path.join('public', 'uploads', 'ordenes', folio.toString(), `firma_tecnico${sufijo}.png`);
                const firmaClientePath = path.join('public', 'uploads', 'ordenes', folio.toString(), `firma_cliente${sufijo}.png`);

                createPDF(create_at, hoy,folio, clienteActual, telefono, email, checkSelectedA,id_tipo_equipo, id_marca, modelo, encargado, descripcion_falla, trabajo_realizado, piezasParaPDF, null, firmaTecnicoPath, firmaClientePath, estado, razon_no_completado, piezas_en_espera)
                    .then((rutaPDF) => {
                        req.session.ultimoPdf = rutaPDF; // para el botón de descarga en /fin
                        transportador.sendMail(mailOptions(email, estado, rutaPDF, folio), (error) => {
                            if (error) console.log("Error enviando email:", error.message);
                        });
                        res.redirect("/fin");
                    })
                    .catch((err) => {
                        // La orden ya quedó guardada; solo falló el PDF.
                        console.log("Error generando PDF:", err.message);
                        res.redirect("/fin");
                    });
        }
        });
    }); // Cierra db.query UPDATE ordenes_servicio
    } // Cierra function guardarOrden
}); // Cierra app.post("/enviarOrden")

app.post('/guardar-firmas', (req, res) => {
            const firmaTecnico = req.body.firmaTecnico;
            const firmaCliente = req.body.firmaCliente;
            const folio = req.body.folio;
            const estado = req.body.estado; // Recibir estado actual

            console.log('=== DEBUG GUARDAR FIRMAS ===');
            console.log('Folio:', folio);
            console.log('Estado recibido:', estado);

            if (!folio) {
                return res.status(400).send('Folio requerido');
            }

            // Determinar si es seguimiento o final
            const esSeguimiento = estado === 'en_seguimiento';
            const sufijo = esSeguimiento ? '_seguimiento' : '';

            console.log('Es seguimiento?:', esSeguimiento);
            console.log('Sufijo:', sufijo);

            // Crear directorio para la orden si no existe
            const uploadPath = path.join('public', 'uploads', 'ordenes', folio.toString());
            if (!fs.existsSync(uploadPath)) {
                fs.mkdirSync(uploadPath, { recursive: true });
            }

            const tecnicoPath = path.join(uploadPath, `firma_tecnico${sufijo}.png`);
            const clientePath = path.join(uploadPath, `firma_cliente${sufijo}.png`);

            const bufferTecnico = Buffer.from(firmaTecnico.split(',')[1], 'base64');
            const bufferCliente = Buffer.from(firmaCliente.split(',')[1], 'base64');

            // Guardar ambas firmas de forma síncrona
            Promise.all([
                sharp(bufferTecnico).toFormat("png").toFile(tecnicoPath),
                sharp(bufferCliente).toFormat('png').toFile(clientePath)
            ])
            .then(() => {
                console.log('Archivos de firma guardados exitosamente');

                // Guardar paths en base de datos según estado
                const tecnicoPathDB = path.join('uploads', 'ordenes', folio.toString(), `firma_tecnico${sufijo}.png`);
                const clientePathDB = path.join('uploads', 'ordenes', folio.toString(), `firma_cliente${sufijo}.png`);

                let updateQuery;
                if (esSeguimiento) {
                    updateQuery = `UPDATE ordenes_servicio
                                   SET firma_tecnico_seguimiento_path = $1, firma_cliente_seguimiento_path = $2
                                   WHERE id = $3`;
                } else {
                    updateQuery = `UPDATE ordenes_servicio
                                   SET firma_tecnico_path = $1, firma_cliente_path = $2
                                   WHERE id = $3`;
                }

                db.query(updateQuery, [tecnicoPathDB, clientePathDB, folio], (err) => {
                    if (err) {
                        console.log('Error actualizar paths firmas:', err.message);
                        return res.status(500).send('Error al guardar firmas');
                    }
                    console.log('Paths de firmas actualizados en BD');
                    res.send('OK');
                });
            })
            .catch((err) => {
                console.error('Error al guardar archivos de firma:', err.message);
                res.status(500).send('Error al guardar firmas');
            });
        });

// Regenerar PDF de una orden específica (usando snapshot inmutable)
app.get("/regenerar-pdf/:id", async (req, res) => {
    if (!req.session.user) {
        req.session.error = 'No estás autenticado';
        return res.redirect("/");
    }

    const ordenId = req.params.id;
    if (!await puedeVerLaOrden(req, ordenId)) return res.status(403).send("Esta orden no es tuya.");

    // Consultar datos completos de la orden (snapshot inmutable) con técnico asignado
    db.query(`
        SELECT o.id, o.create_at, o.fecha_servicio, o.estado, o.cliente_nombre, o.cliente_telefono,
               o.cliente_email, o.descripcion_falla, o.trabajo_realizado, o.id_tipo_equipo, o.id_marca,
               o.modelo, o.razon_no_completado, o.piezas_en_espera, o.firma_tecnico_path, o.firma_cliente_path,
               te.nombre as tipo_equipo_nombre,
               m.nombre as marca_nombre,
               u.username as tecnico_asignado
        FROM ordenes_servicio o
        LEFT JOIN tipos_equipo te ON o.id_tipo_equipo = te.id
        LEFT JOIN marcas m ON o.id_marca = m.id
        LEFT JOIN usuarios u ON o.id_usu_tecnico = u.id
        WHERE o.id = $1
        LIMIT 1
    `, [ordenId], (err, ordenResult) => {
        if (err || ordenResult.rows.length === 0) {
            console.log("Error al obtener orden: " + (err?.stack || "No encontrada"));
            return res.status(404).send("Orden no encontrada");
        }

        const orden = ordenResult.rows[0];

        // Construir rutas de firmas específicas de esta orden
        const firmaTecnicoPath = orden.firma_tecnico_path ?
            path.join('public', orden.firma_tecnico_path) : null;
        const firmaClientePath = orden.firma_cliente_path ?
            path.join('public', orden.firma_cliente_path) : null;

        // Consultar tipos de servicio (IDs como strings para el PDF)
        db.query(`
            SELECT osts.id_tipo_servicio
            FROM ordenes_servicio_tipos_servicio osts
            WHERE osts.id_orden_servicio = $1
        `, [ordenId], (err, tiposResult) => {
            const tiposServicio = tiposResult ? tiposResult.rows.map(t => String(t.id_tipo_servicio)) : [];

            // Consultar piezas (solo las que tienen número de parte válido)
            db.query(`
                SELECT no_parte, cantidad, descripcion, marca
                FROM piezas_danadas
                WHERE id_orden_servicio = $1
                AND no_parte IS NOT NULL
                AND no_parte != ''
            `, [ordenId], (err, piezasResult) => {
                const piezas = piezasResult?.rows || [];

                // Formatear fechas igual que en el PDF automático
                const createAtFormatted = orden.create_at ?
                    new Date(orden.create_at).toLocaleDateString("es-MX") : '';
                const fechaServicioFormatted = orden.fecha_servicio ?
                    new Date(orden.fecha_servicio).toISOString().split('T')[0] : '';

                // Generar PDF (usa snapshot inmutable con técnico correcto)
                createPDF(
                    createAtFormatted,
                    fechaServicioFormatted,
                    String(orden.id),
                    orden.cliente_nombre,
                    orden.cliente_telefono || '',
                    orden.cliente_email || '',
                    tiposServicio,
                    String(orden.id_tipo_equipo || ''),
                    String(orden.id_marca || ''),
                    orden.modelo || '',
                    orden.tecnico_asignado || 'N/A',
                    orden.descripcion_falla || '',
                    orden.trabajo_realizado || '',
                    piezas,
                    null,
                    firmaTecnicoPath,
                    firmaClientePath,
                    orden.estado || 'completada',
                    orden.razon_no_completado || null,
                    orden.piezas_en_espera || null
                )
                .then((rutaPDF) => {
                    res.download(rutaPDF, `Orden_${ordenId}.pdf`, (err) => {
                        if (err) console.error("Error descargando PDF:", err.message);
                        fs.unlink(rutaPDF, () => {});
                    });
                })
                .catch((err) => {
                    console.error("Error generando PDF:", err.message);
                    res.status(500).send("Error al generar PDF");
                });
            });
        });
    });
});

app.get("/regenerar-pdf-seguimiento/:id", async (req, res) => {
    if (!req.session.user) {
        req.session.error = 'No estás autenticado';
        return res.redirect("/");
    }

    const ordenId = req.params.id;
    if (!await puedeVerLaOrden(req, ordenId)) return res.status(403).send("Esta orden no es tuya.");

    // Consultar datos completos de la orden
    db.query(`
        SELECT o.id, o.create_at, o.fecha_servicio, o.estado, o.cliente_nombre, o.cliente_telefono,
               o.cliente_email, o.descripcion_falla, o.trabajo_realizado, o.id_tipo_equipo, o.id_marca,
               o.modelo, o.razon_no_completado, o.piezas_en_espera,
               o.firma_tecnico_seguimiento_path, o.firma_cliente_seguimiento_path,
               te.nombre as tipo_equipo_nombre,
               m.nombre as marca_nombre,
               u.username as tecnico_asignado
        FROM ordenes_servicio o
        LEFT JOIN tipos_equipo te ON o.id_tipo_equipo = te.id
        LEFT JOIN marcas m ON o.id_marca = m.id
        LEFT JOIN usuarios u ON o.id_usu_tecnico = u.id
        WHERE o.id = $1
        LIMIT 1
    `, [ordenId], (err, ordenResult) => {
        if (err || ordenResult.rows.length === 0) {
            console.log("Error al obtener orden: " + (err?.stack || "No encontrada"));
            return res.status(404).send("Orden no encontrada");
        }

        const orden = ordenResult.rows[0];

        // Verificar que tenga datos de seguimiento
        if (!orden.razon_no_completado && !orden.piezas_en_espera) {
            return res.status(400).send("Esta orden no tiene historial de seguimiento");
        }

        // Construir rutas de FIRMAS DE SEGUIMIENTO (NO las finales)
        const firmaTecnicoPath = orden.firma_tecnico_seguimiento_path ?
            path.join('public', orden.firma_tecnico_seguimiento_path) : null;
        const firmaClientePath = orden.firma_cliente_seguimiento_path ?
            path.join('public', orden.firma_cliente_seguimiento_path) : null;

        // Consultar tipos de servicio
        db.query(`
            SELECT osts.id_tipo_servicio
            FROM ordenes_servicio_tipos_servicio osts
            WHERE osts.id_orden_servicio = $1
        `, [ordenId], (err, tiposResult) => {
            const tiposServicio = tiposResult ? tiposResult.rows.map(t => String(t.id_tipo_servicio)) : [];

            // Consultar piezas (solo las que tienen número de parte válido)
            db.query(`
                SELECT no_parte, cantidad, descripcion, marca
                FROM piezas_danadas
                WHERE id_orden_servicio = $1
                AND no_parte IS NOT NULL
                AND no_parte != ''
            `, [ordenId], (err, piezasResult) => {
                const piezas = piezasResult?.rows || [];

                // Formatear fechas
                const createAtFormatted = orden.create_at ?
                    new Date(orden.create_at).toLocaleDateString("es-MX") : '';
                const fechaServicioFormatted = orden.fecha_servicio ?
                    new Date(orden.fecha_servicio).toLocaleDateString("es-MX") : '';

                // Generar PDF FORZANDO estado 'en_seguimiento' para mostrar esos campos
                createPDF(
                    createAtFormatted,
                    fechaServicioFormatted,
                    String(orden.id),
                    orden.cliente_nombre,
                    orden.cliente_telefono || '',
                    orden.cliente_email || '',
                    tiposServicio,
                    String(orden.id_tipo_equipo || ''),
                    String(orden.id_marca || ''),
                    orden.modelo || '',
                    orden.tecnico_asignado || 'N/A',
                    orden.descripcion_falla || '',
                    orden.trabajo_realizado || '',
                    piezas,
                    null,
                    firmaTecnicoPath,
                    firmaClientePath,
                    'en_seguimiento', // FORZAR estado seguimiento
                    orden.razon_no_completado,
                    orden.piezas_en_espera
                )
                .then((rutaPDF) => {
                    res.download(rutaPDF, `Orden_${ordenId}_Seguimiento.pdf`, (err) => {
                        if (err) console.error("Error descargando PDF:", err.message);
                        fs.unlink(rutaPDF, () => {});
                    });
                })
                .catch((err) => {
                    console.error("Error generando PDF:", err.message);
                    res.status(500).send("Error al generar PDF");
                });
            });
        });
    });
});

// Multer guarda en disco antes de que podamos validar nada. Si la subida se
// rechaza hay que borrar lo que dejo: si no, queda de basura y, peor, en la
// carpeta de una orden que no es suya.
function descartarSubida(archivos) {
    for (const archivo of archivos) {
        fs.unlink(archivo.path, (err) => {
            if (err) console.log("No se pudo borrar la subida descartada:", err.message);
        });
    }
}

// Señal debil: el tecnico guarda el texto donde esta y sube las fotos cuando
// llega a un lugar con internet, sin rellenar el formulario otra vez. La orden
// se queda en seguimiento hasta que tenga evidencia y pueda completarse.
app.post("/orden/:id/fotos", uploadPosterior.array('archivos', 10), (req, res) => {
    if (!req.session.user) {
        req.session.error = 'No estás autenticado';
        return res.redirect("/");
    }

    const esTecnico = req.session.role === 2;
    const destino = esTecnico ? "/historialPendientesTecnico" : "/historial";
    const ordenId = parseInt(req.params.id);
    const archivos = req.files || [];

    if (!ordenId || archivos.length === 0) {
        descartarSubida(archivos);
        req.session.error = 'No seleccionaste ninguna foto';
        return res.redirect(destino);
    }

    // Un tecnico solo puede subir a las ordenes que tiene asignadas.
    const condicion = esTecnico ? ' AND id_usu_tecnico = $2' : '';
    const parametros = esTecnico ? [ordenId, req.session.userId] : [ordenId];

    db.query(`SELECT id FROM ordenes_servicio WHERE id = $1${condicion}`, parametros, (err, resOrden) => {
        if (err || resOrden.rows.length === 0) {
            if (err) console.log("Error validando la orden:", err.message);
            descartarSubida(archivos);
            req.session.error = 'Esa orden no es tuya o no existe';
            return res.redirect(destino);
        }

        // Continuar la numeracion de archivos de la orden en vez de repetir desde 1.
        db.query('SELECT COALESCE(MAX(orden), 0) AS ultimo FROM ordenes_archivos WHERE id_orden_servicio = $1',
            [ordenId], (errMax, resMax) => {
            let siguiente = (resMax?.rows[0]?.ultimo || 0);

            for (const archivo of archivos) {
                siguiente++;
                const esVideo = /\.(mp4|mov|avi|webm|3gp)$/i.test(archivo.filename);
                const rutaRelativa = path.join('uploads', 'ordenes', String(ordenId), archivo.filename);
                db.query(`INSERT INTO ordenes_archivos (id_orden_servicio, tipo, ruta, nombre_original, orden)
                          VALUES ($1, $2, $3, $4, $5)`,
                    [ordenId, esVideo ? 'video' : 'foto', rutaRelativa, archivo.originalname, siguiente],
                    (errIns) => { if (errIns) console.log("Error guardando archivo:", errIns.message); });
            }

            const fotos = archivos.filter(a => !/\.(mp4|mov|avi|webm|3gp)$/i.test(a.filename)).length;
            req.session.error = fotos > 0
                ? `Se subieron ${fotos} foto${fotos !== 1 ? 's' : ''} a la orden #${ordenId}. Ya puedes completarla.`
                : `Se subieron ${archivos.length} archivo${archivos.length !== 1 ? 's' : ''} a la orden #${ordenId}.`;
            res.redirect(destino);
        });
    });
});

app.get("/fin", (req, res) => {
    if (!req.session.user) {
        req.session.error = 'No estás autenticado';
        return res.redirect("/");
    }
    res.render("fin.ejs", {});
});

app.post("/logoutFin", (req, res) => {  //boton log Out de fin.ejs para cierre de sesion y envio a http 'descargar-pdf'
     req.session.destroy((err) => {
    if (err) {
      console.log(err);
    } else {
     res.set("Content-Type", "text/html");
  res.send(`
    <html>
      <head>
        <meta http-equiv="refresh" content="5;url=/" />
      </head>
      <body>
        <script>
          // Iniciar descarga automática
          window.location.href = 'descargar-pdf'; 
          // Redirigir después de 5 segundos
          setTimeout(() => {
            window.location.href = '/';
          }, 200);
        </script>
      </body>
    </html>
  `);
    }
});   
    
});


app.post("/logout", (req, res) => {  
     req.session.destroy((err) => {
    if (err) {
      console.log(err);
    } else {
    res.redirect("/");
    }
});   
});



app.get('/descargar-pdf', (req, res) => { //descarga el PDF de la orden que se acaba de enviar (boton en fin.ejs)
  if (!req.session.user) {
    return res.status(401).send("No autorizado");
  }
  const rutaPDF = req.session.ultimoPdf;
  if (!rutaPDF || !fs.existsSync(rutaPDF)) {
    return res.status(404).send("No hay PDF disponible para descargar");
  }
  res.download(rutaPDF, path.basename(rutaPDF), (err) => {
    if (err) console.error("Error descargando el archivo:", err.message);
  });
});

app.get("/menuAdmin", (req, res) => { //ruta GET para menuAdmin con stats + ultimas ordenes
    if (!req.session.user || req.session.role !== 1) {
        req.session.error = 'No tienes permisos';
        return res.redirect("/");
    }

    db.query(`
        SELECT
            COUNT(*) FILTER (WHERE estado IN ('Abierto','en_seguimiento')) AS abiertas,
            COUNT(*) FILTER (WHERE estado = 'completada') AS completadas,
            COUNT(*) AS total
        FROM ordenes_servicio
    `, (err, statsResult) => {
        const stats = err
            ? { abiertas: 0, completadas: 0, total: 0 }
            : {
                abiertas:    parseInt(statsResult.rows[0].abiertas)    || 0,
                completadas: parseInt(statsResult.rows[0].completadas) || 0,
                total:       parseInt(statsResult.rows[0].total)       || 0
              };
        if (err) console.log("Error stats menuAdmin:", err.stack);

        db.query(`
            SELECT s.id,
                   TO_CHAR(s.create_at, 'DD-MM-YYYY')      AS create_at,
                   TO_CHAR(s.fecha_servicio, 'DD-MM-YYYY') AS fecha_servicio,
                   s.estado, c.nombre
            FROM ordenes_servicio s
            INNER JOIN clientes c ON c.id = s.id_cliente
            ORDER BY s.id DESC
            LIMIT 10
        `, (err2, recientesResult) => {
            if (err2) console.log("Error ordenes recientes menuAdmin:", err2.stack);
            res.render("menuAdmin.ejs", {
                stats,
                ordenesRecientes: err2 ? [] : recientesResult.rows
            });
        });
    });
});

app.post("/inicio", (req, res) => { //boton de inicio de encabezados usuario administrador
    if (!req.session.user || req.session.role !== 1) {
        req.session.error = 'No tienes permisos';
        return res.redirect("/");
    }
    res.redirect("/menuAdmin");
});

// ── Sección Máquinas (admin only) ─────────────────────────────────────────
// Lista de máquinas con búsqueda por serie/modelo/cliente/marca + paginación
app.get("/maquinas", async (req, res) => {
    if (!req.session.user || req.session.role !== 1) {
        req.session.error = 'No tienes permisos';
        return res.redirect("/");
    }

    try {
        const q      = (req.query.q || '').trim();
        const page   = Math.max(1, parseInt(req.query.page) || 1);
        const limit  = PAGINATION_LIMIT;
        const offset = (page - 1) * limit;

        const filtro = `%${q}%`;
        const where  = q
            ? `WHERE m.numero_serie ILIKE $1 OR m.modelo ILIKE $1 OR c.nombre ILIKE $1 OR ma.nombre ILIKE $1`
            : '';

        const baseFrom = `
            FROM maquinas m
            LEFT JOIN clientes      c  ON c.id  = m.id_cliente
            LEFT JOIN marcas        ma ON ma.id = m.id_marca
            LEFT JOIN tipos_equipo  te ON te.id = m.id_tipo_equipo
            LEFT JOIN ordenes_servicio uo ON uo.id = m.ultima_orden_id
        `;

        const countParams = q ? [filtro] : [];
        const countResult = await db.query(`SELECT COUNT(*) AS total ${baseFrom} ${where}`, countParams);
        const totalRegistros = parseInt(countResult.rows[0].total) || 0;
        const totalPages     = Math.max(1, Math.ceil(totalRegistros / limit));

        const listParams = q ? [filtro, limit, offset] : [limit, offset];
        const limitClause = q ? 'LIMIT $2 OFFSET $3' : 'LIMIT $1 OFFSET $2';

        const listResult = await db.query(`
            SELECT
                m.id, m.numero_serie, m.modelo,
                m.total_servicios, m.total_reparaciones, m.total_mantenimientos, m.total_diagnosticos,
                ma.nombre AS marca_nombre,
                te.nombre AS tipo_equipo_nombre,
                c.nombre  AS cliente_nombre,
                TO_CHAR(uo.fecha_servicio, 'DD-MM-YYYY') AS ultima_fecha_servicio,
                m.ultima_orden_id
            ${baseFrom}
            ${where}
            ORDER BY m.fecha_ultima_actualizacion DESC NULLS LAST
            ${limitClause}
        `, listParams);

        res.render("maquinas.ejs", {
            maquinas: listResult.rows,
            q,
            currentPage: page,
            totalPages,
            queryParams: q ? `q=${encodeURIComponent(q)}&` : '',
            pageParam: 'page',
            totalRegistros
        });
    } catch (err) {
        console.log("Error /maquinas:", err.stack);
        res.status(500).send("Error al cargar máquinas");
    }
});

// Detalle de una máquina con historial completo de órdenes + fotos/videos/firmas
app.get("/maquina/:id", async (req, res) => {
    if (!req.session.user || req.session.role !== 1) {
        req.session.error = 'No tienes permisos';
        return res.redirect("/");
    }

    try {
        const maquinaId = parseInt(req.params.id);
        if (!maquinaId) return res.redirect("/maquinas");

        const maqResult = await db.query(`
            SELECT m.*,
                   TO_CHAR(m.fecha_primer_registro, 'DD-MM-YYYY')       AS fecha_primer_registro_fmt,
                   TO_CHAR(m.fecha_ultima_actualizacion AT TIME ZONE 'UTC' AT TIME ZONE 'America/Mexico_City', 'DD-MM-YYYY')  AS fecha_ultima_actualizacion_fmt,
                   c.nombre AS cliente_nombre,
                   c.email  AS cliente_email,
                   c.rfc    AS cliente_rfc,
                   ma.nombre AS marca_nombre,
                   te.nombre AS tipo_equipo_nombre
            FROM maquinas m
            LEFT JOIN clientes     c  ON c.id  = m.id_cliente
            LEFT JOIN marcas       ma ON ma.id = m.id_marca
            LEFT JOIN tipos_equipo te ON te.id = m.id_tipo_equipo
            WHERE m.id = $1
        `, [maquinaId]);

        if (maqResult.rows.length === 0) return res.redirect("/maquinas");
        const maquina = maqResult.rows[0];

        // Órdenes que pertenecen a esta máquina:
        //  - serie debe coincidir
        //  - si la máquina tiene marca/modelo, las órdenes deben coincidir (o tener NULL = orden incompleta)
        //  - si la máquina aún no tiene marca/modelo, traer todas las órdenes con esa serie
        const ordenesResult = await db.query(`
            SELECT o.id, o.estado,
                   TO_CHAR(o.create_at, 'DD-MM-YYYY')      AS create_at,
                   TO_CHAR(o.fecha_servicio, 'DD-MM-YYYY') AS fecha_servicio,
                   o.descripcion_falla, o.trabajo_realizado, o.comentarios,
                   COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.firstname, u.lastname)), ''), u.username) AS tecnico_nombre
            FROM ordenes_servicio o
            LEFT JOIN usuarios u ON u.id = o.id_usu_tecnico
            WHERE UPPER(o.serie) = $1
              AND ($2::int  IS NULL OR o.id_marca IS NULL OR o.id_marca = $2)
              AND ($3::text IS NULL OR o.modelo   IS NULL OR UPPER(o.modelo) = $3)
            ORDER BY o.id DESC
        `, [maquina.numero_serie, maquina.id_marca, maquina.modelo]);

        const ordenes  = ordenesResult.rows;
        const ordenIds = ordenes.map(o => o.id);

        const archivosPorOrden       = {};
        const tiposServicioPorOrden  = {};
        const piezasPorOrden         = {};

        if (ordenIds.length > 0) {
            const [archivosRes, tiposRes, piezasRes] = await Promise.all([
                db.query(
                    `SELECT id_orden_servicio, tipo, ruta, nombre_original
                     FROM ordenes_archivos
                     WHERE id_orden_servicio = ANY($1::int[])
                     ORDER BY orden ASC`,
                    [ordenIds]
                ),
                db.query(
                    `SELECT osts.id_orden_servicio, ts.nombre
                     FROM ordenes_servicio_tipos_servicio osts
                     JOIN tipos_servicio ts ON osts.id_tipo_servicio = ts.id
                     WHERE osts.id_orden_servicio = ANY($1::int[])`,
                    [ordenIds]
                ),
                db.query(
                    `SELECT id_orden_servicio, no_parte, cantidad, descripcion, marca
                     FROM piezas_danadas
                     WHERE id_orden_servicio = ANY($1::int[])`,
                    [ordenIds]
                )
            ]);

            for (const a of archivosRes.rows) {
                if (!archivosPorOrden[a.id_orden_servicio]) {
                    archivosPorOrden[a.id_orden_servicio] = { fotos: [], videos: [] };
                }
                if (a.tipo === 'foto')       archivosPorOrden[a.id_orden_servicio].fotos.push(a);
                else if (a.tipo === 'video') archivosPorOrden[a.id_orden_servicio].videos.push(a);
            }
            for (const t of tiposRes.rows) {
                (tiposServicioPorOrden[t.id_orden_servicio] ||= []).push(t.nombre);
            }
            for (const p of piezasRes.rows) {
                (piezasPorOrden[p.id_orden_servicio] ||= []).push(p);
            }
        }

        res.render("maquinaDetalle.ejs", {
            maquina,
            ordenes,
            archivosPorOrden,
            tiposServicioPorOrden,
            piezasPorOrden
        });
    } catch (err) {
        console.log("Error /maquina/:id:", err.stack);
        res.redirect("/maquinas");
    }
});

app.get("/historialPendientesTecnico", (req, res) => { //ruta GET para historial técnico
    if (!req.session.user || req.session.role !== 2) {
        req.session.error = 'No tienes permisos';
        return res.redirect("/");
    }
    const usuario = req.session.user;
    const userId = req.session.userId;

    // Paginación independiente para cada tabla
    const pageAbiertas = parseInt(req.query.pageAbiertas) || 1;
    const pageCompletadas = parseInt(req.query.pageCompletadas) || 1;
    const limit = PAGINATION_LIMIT;
    const offsetAbiertas = (pageAbiertas - 1) * limit;
    const offsetCompletadas = (pageCompletadas - 1) * limit;

    // Contar órdenes abiertas
    db.query(`SELECT COUNT(*) FROM ordenes_servicio WHERE estado IN ('Abierto', 'en_seguimiento') AND id_usu_tecnico=$1`, [userId], (err, countAbiertas) => {
        if(err){
            console.log("Error count abiertas: " + err.stack);
            return res.redirect("/");
        }
        const totalAbiertas = parseInt(countAbiertas.rows[0].count);
        const totalPagesAbiertas = Math.ceil(totalAbiertas / limit);

        // Obtener órdenes abiertas paginadas
        db.query(`SELECT s.id, TO_CHAR(s.create_at, 'DD-MM-YYYY') AS create_at, estado, nombre,
                   (SELECT count(*) FROM ordenes_archivos a
                    WHERE a.id_orden_servicio = s.id AND a.tipo = 'foto')::int AS fotos
            FROM ordenes_servicio s
            INNER JOIN clientes c ON c.id=s.id_cliente
            WHERE s.estado IN ('Abierto', 'en_seguimiento') AND s.id_usu_tecnico=$1
            ORDER BY s.id DESC LIMIT $2 OFFSET $3`, [userId, limit, offsetAbiertas], (err, abiertas) =>{
            if(err){
                console.log("Error órdenes abiertas: " + err.stack);
                return res.redirect("/");
            }

            // Contar órdenes completadas
            db.query(`SELECT COUNT(*) FROM ordenes_servicio WHERE estado='completada' AND id_usu_tecnico=$1`, [userId], (err, countCompletadas) => {
                if(err){
                    console.log("Error count completadas: " + err.stack);
                    return res.redirect("/");
                }
                const totalCompletadas = parseInt(countCompletadas.rows[0].count);
                const totalPagesCompletadas = Math.ceil(totalCompletadas / limit);

                // Obtener órdenes completadas paginadas
                db.query(`SELECT s.id, TO_CHAR(s.create_at, 'DD-MM-YYYY') AS create_at,
                    TO_CHAR(s.fecha_servicio, 'DD-MM-YYYY') AS fecha_servicio, estado, nombre
                    FROM ordenes_servicio s
                    INNER JOIN clientes c ON c.id=s.id_cliente
                    WHERE s.estado='completada' AND s.id_usu_tecnico=$1
                    ORDER BY s.id DESC LIMIT $2 OFFSET $3`, [userId, limit, offsetCompletadas], (err, completadas) =>{
                    if(err){
                        console.log("Error órdenes completadas: " + err.stack);
                        return res.redirect("/");
                    }
                    res.render("historialPendientes.ejs", {
                        usuario: usuario,
                        historialAbiertas: abiertas.rows,
                        historialCompletadas: completadas.rows,
                        totalAbiertas: totalAbiertas,
                        totalCompletadas: totalCompletadas,
                        currentPageAbiertas: pageAbiertas,
                        totalPagesAbiertas: totalPagesAbiertas,
                        currentPageCompletadas: pageCompletadas,
                        totalPagesCompletadas: totalPagesCompletadas
                    });
                });
            });
        });
    });
});

app.post("/inicioTecnico", (req, res) => { //boton de inicio de encabezados usuario tecnico
    if (!req.session.user || req.session.role !== 2) {
        req.session.error = 'No tienes permisos';
        return res.redirect("/");
    }
    res.redirect("/historialPendientesTecnico");
});



app.listen(port, '0.0.0.0', ()=>{ //inicio de servidor para comenzar a escuchar en puerto 3000 en todas las interfaces de red
    console.log(`Servidor corriendo en:`);
    console.log(`  - Local:   http://localhost:${port}`);
    console.log(`  - Red:     http://<TU_IP_LOCAL>:${port}`);
    console.log(`\nPara acceder desde tu celular:`);
    console.log(`1. Conecta tu celular a la misma red WiFi`);
    console.log(`2. Obtén tu IP con: ipconfig (Windows) o ifconfig (Mac/Linux)`);
    console.log(`3. Abre en tu celular: http://<TU_IP>:${port}`);
});