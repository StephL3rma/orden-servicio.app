import PDFDocument from 'pdfkit';
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import db from './db.js';

// ==================== CONSTANTES Y HELPERS ====================

const COLORS = {
    primary: '#0a7ea4',
    danger: '#DC3545',
    success: '#28A745',
    warning: '#FFC107',
    text: '#333333',
    lightGray: '#F8F9FA',
    border: '#DDDDDD'
};

const MARGINS = {
    top: 50,
    bottom: 50,
    left: 50,
    right: 50
};

const CARPETA_PDF = 'temp';

// Los PDF son desechables: se mandan por correo o se descargan al momento.
// Borramos los de más de un día para que la carpeta no crezca sin límite.
function limpiarPDFsViejos() {
    const unDia = 24 * 60 * 60 * 1000;
    try {
        for (const archivo of fs.readdirSync(CARPETA_PDF)) {
            const ruta = path.join(CARPETA_PDF, archivo);
            if (Date.now() - fs.statSync(ruta).mtimeMs > unDia) fs.unlinkSync(ruta);
        }
    } catch (err) {
        console.log('No se pudieron limpiar PDFs viejos:', err.message);
    }
}

// Función para formatear fechas de manera consistente
function formatDate(dateInput) {
    if (!dateInput) return 'N/A';

    let date;
    if (typeof dateInput === 'string') {
        // Formato "DD-MM-YYYY" (PostgreSQL TO_CHAR)
        if (dateInput.match(/^\d{2}-\d{2}-\d{4}$/)) {
            const [day, month, year] = dateInput.split('-');
            date = new Date(year, month - 1, day);
        }
        // Formato "YYYY-MM-DD" (ISO)
        else if (dateInput.match(/^\d{4}-\d{2}-\d{2}$/)) {
            const [year, month, day] = dateInput.split('-');
            date = new Date(year, month - 1, day);
        }
        // Formato "DD/MM/YYYY" (toLocaleDateString)
        else if (dateInput.match(/^\d{1,2}\/\d{1,2}\/\d{4}$/)) {
            const [day, month, year] = dateInput.split('/');
            date = new Date(year, month - 1, day);
        }
        // Cualquier otro formato, intentar parsear
        else {
            date = new Date(dateInput);
        }
    } else {
        date = new Date(dateInput);
    }

    if (isNaN(date.getTime())) return 'N/A';

    // Formato de salida consistente: DD/MM/YYYY
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const year = date.getFullYear();

    return `${day}/${month}/${year}`;
}

// Mapeo de catálogos (deben coincidir exactamente con la base de datos)
const CATALOGOS = {
    tiposServicio: {
        '1': 'Recolección',
        '2': 'Diagnóstico',
        '3': 'Mantenimiento',
        '4': 'Puesta en marcha',
        '5': 'Reparación',
        '6': 'Instalación',
        '7': 'Otro'
    },
    tiposEquipo: {
        '1': 'CENTRO LAVADO',
        '2': 'CENTRO SECADO',
        '3': 'LAVADORA',
        '4': 'SECADORA'
    },
    marcas: {
        '1': 'ADC',
        '2': 'DANUBE',
        '3': 'LG',
        '4': 'MAYTAG'
    }
};

function getNombreTipoServicio(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return 'N/A';
    return ids.map(id => CATALOGOS.tiposServicio[String(id)] || 'Otro').join(', ');
}

function getNombreTipoEquipo(id) {
    return CATALOGOS.tiposEquipo[String(id)] || 'N/A';
}

function getNombreMarca(id) {
    return CATALOGOS.marcas[String(id)] || 'N/A';
}

// ==================== FUNCIÓN PRINCIPAL ====================

// Las fotos son la evidencia del trabajo, asi que van en el reporte. Se reducen
// antes de embeberlas porque las del celular pesan varios MB cada una y el PDF
// se manda por correo; sin esto el adjunto no pasa. .rotate() respeta la
// orientacion EXIF, si no las fotos verticales salen acostadas.
async function agregarEvidenciaFotografica(doc, folio) {
    // La lista sale de la base, no de la carpeta: un archivo que quedo suelto
    // ahi sin registrarse no es evidencia de esta orden y no debe aparecer.
    let fotos = [];
    try {
        const registradas = await db.query(
            `SELECT ruta FROM ordenes_archivos
             WHERE id_orden_servicio = $1 AND tipo = 'foto'
             ORDER BY orden ASC, id ASC`, [folio]);
        fotos = registradas.rows
            .map(f => path.join('public', f.ruta))
            .filter(ruta => fs.existsSync(ruta)); // lo que ya no esta en disco se salta
    } catch (err) {
        console.log(`No se pudo leer las fotos de la orden ${folio}: ${err.message}`);
        return;
    }
    if (fotos.length === 0) return;

    const COLUMNAS = 2, POR_PAGINA = 4, ANCHO = 235, ALTO = 300, SEPARACION = 20;

    for (let i = 0; i < fotos.length; i++) {
        const posicion = i % POR_PAGINA;

        if (posicion === 0) {
            doc.addPage();
            doc.font('Helvetica-Bold').fontSize(12).fillColor(COLORS.primary)
               .text('EVIDENCIA FOTOGRÁFICA', MARGINS.left, MARGINS.top);
            doc.font('Helvetica').fontSize(8).fillColor(COLORS.text)
               .text(`Orden #${folio} · ${fotos.length} foto${fotos.length !== 1 ? 's' : ''}`,
                     MARGINS.left, MARGINS.top + 16);
        }

        const x = MARGINS.left + (posicion % COLUMNAS) * (ANCHO + SEPARACION);
        const y = MARGINS.top + 40 + Math.floor(posicion / COLUMNAS) * (ALTO + SEPARACION);

        try {
            const imagen = await sharp(fotos[i])
                .rotate()
                .resize({ width: 900, height: 900, fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 72 })
                .toBuffer();
            doc.image(imagen, x, y, { fit: [ANCHO, ALTO - 14], align: 'center' });
        } catch (err) {
            // Una foto corrupta no puede tumbar el reporte entero.
            console.log(`No se pudo embeber ${path.basename(fotos[i])}: ${err.message}`);
            doc.font('Helvetica').fontSize(8).fillColor(COLORS.danger)
               .text('No se pudo leer esta imagen', x, y, { width: ANCHO });
        }

        doc.font('Helvetica').fontSize(7).fillColor(COLORS.text)
           .text(`Foto ${i + 1} de ${fotos.length}`, x, y + ALTO - 8, { width: ANCHO, align: 'center' });
    }
}

async function createPDF(
    create_at,
    fecha,
    folio,
    cliente,
    telefono,
    correo,
    tipoServicio,
    tipoEquipo,
    marca,
    modelo,
    tecnico,
    falla,
    trabajo,
    piezas,
    modified_at = null,
    firmaTecnicoPath = null,
    firmaClientePath = null,
    estado = 'completada',
    razon_no_completado = null,
    piezas_en_espera = null
) {
    const doc = new PDFDocument({
        size: 'letter',
        margins: MARGINS
    });

    // Un archivo por PDF: si dos técnicos cierran orden al mismo tiempo,
    // un archivo compartido haría que uno reciba el PDF del otro.
    if (!fs.existsSync(CARPETA_PDF)) fs.mkdirSync(CARPETA_PDF, { recursive: true });
    limpiarPDFsViejos();

    const rutaPDF = path.join(CARPETA_PDF, `orden_${folio}_${Date.now()}.pdf`);
    const writeStream = fs.createWriteStream(rutaPDF);
    doc.pipe(writeStream);

    let yPosition = MARGINS.top;

    // ==================== ENCABEZADO ====================

    // Logo
    try {
        if (fs.existsSync('public/images/distribucion.png')) {
            doc.image('public/images/distribucion.png', 420, 30, {
                fit: [130, 80],
                align: 'right'
            });
        }
    } catch (err) {
        console.log('Logo no encontrado:', err.message);
    }

    // Título
    doc.fontSize(20)
       .fillColor(COLORS.primary)
       .font('Helvetica-Bold')
       .text('ORDEN DE SERVICIO', MARGINS.left, yPosition, { align: 'left' });

    yPosition += 40;

    // ==================== INFORMACIÓN PRINCIPAL ====================

    // Box con info principal
    doc.rect(MARGINS.left, yPosition, 510, 80)
       .lineWidth(1)
       .strokeColor(COLORS.border)
       .stroke();

    const infoStartY = yPosition + 15;

    // Columna 1
    doc.fontSize(9)
       .fillColor(COLORS.text)
       .font('Helvetica-Bold')
       .text('FECHA EMISIÓN:', MARGINS.left + 15, infoStartY);
    doc.font('Helvetica')
       .text(formatDate(create_at), MARGINS.left + 15, infoStartY + 12);

    doc.font('Helvetica-Bold')
       .text('FECHA CIERRE:', MARGINS.left + 15, infoStartY + 35);
    doc.font('Helvetica')
       .text(formatDate(fecha), MARGINS.left + 15, infoStartY + 47);

    // Columna 2
    doc.font('Helvetica-Bold')
       .text('FOLIO:', 240, infoStartY);
    doc.font('Helvetica')
       .fontSize(16)
       .fillColor(COLORS.primary)
       .text(`#${folio}`, 240, infoStartY + 12);

    // Estado
    const estadoTexto = estado === 'en_seguimiento' ? 'SEGUIMIENTO' :
                       estado === 'completada' ? 'COMPLETADA' : 'ABIERTO';
    const estadoColor = estado === 'en_seguimiento' ? COLORS.danger :
                       estado === 'completada' ? COLORS.success : COLORS.warning;

    doc.fontSize(9)
       .fillColor(COLORS.text)
       .font('Helvetica-Bold')
       .text('ESTADO:', 240, infoStartY + 35);

    doc.fontSize(11)
       .fillColor(estadoColor)
       .font('Helvetica-Bold')
       .text(estadoTexto, 240, infoStartY + 47);

    // Columna 3 (Técnico)
    doc.fontSize(9)
       .fillColor(COLORS.text)
       .font('Helvetica-Bold')
       .text('TÉCNICO:', 400, infoStartY);
    doc.font('Helvetica')
       .fontSize(8)
       .text(tecnico || 'N/A', 400, infoStartY + 12, { width: 145, ellipsis: true });

    yPosition += 100;

    // ==================== DATOS DEL CLIENTE ====================

    doc.fontSize(12)
       .fillColor(COLORS.primary)
       .font('Helvetica-Bold')
       .text('DATOS DEL CLIENTE', MARGINS.left, yPosition);

    yPosition += 20;

    doc.rect(MARGINS.left, yPosition, 510, 65)
       .fillAndStroke(COLORS.lightGray, COLORS.border);

    const clienteY = yPosition + 12;

    doc.fontSize(9)
       .fillColor(COLORS.text)
       .font('Helvetica-Bold')
       .text('Cliente:', MARGINS.left + 15, clienteY);
    doc.font('Helvetica')
       .text(cliente || 'N/A', MARGINS.left + 70, clienteY, { width: 200 });

    doc.font('Helvetica-Bold')
       .text('Teléfono:', MARGINS.left + 15, clienteY + 20);
    doc.font('Helvetica')
       .text(telefono || 'N/A', MARGINS.left + 70, clienteY + 20);

    doc.font('Helvetica-Bold')
       .text('Correo:', MARGINS.left + 15, clienteY + 40);
    doc.font('Helvetica')
       .fontSize(8)
       .text(correo || 'N/A', MARGINS.left + 70, clienteY + 40, { width: 450 });

    yPosition += 80;

    // ==================== INFORMACIÓN DEL EQUIPO ====================

    doc.fontSize(12)
       .fillColor(COLORS.primary)
       .font('Helvetica-Bold')
       .text('INFORMACIÓN DEL EQUIPO', MARGINS.left, yPosition);

    yPosition += 20;

    doc.rect(MARGINS.left, yPosition, 510, 85)
       .fillAndStroke(COLORS.lightGray, COLORS.border);

    const equipoY = yPosition + 12;

    doc.fontSize(9)
       .fillColor(COLORS.text)
       .font('Helvetica-Bold')
       .text('Tipo de Servicio:', MARGINS.left + 15, equipoY);
    doc.font('Helvetica')
       .fontSize(8)
       .text(getNombreTipoServicio(tipoServicio), MARGINS.left + 105, equipoY, { width: 430 });

    doc.fontSize(9)
       .font('Helvetica-Bold')
       .text('Tipo de Equipo:', MARGINS.left + 15, equipoY + 20);
    doc.font('Helvetica')
       .text(getNombreTipoEquipo(tipoEquipo), MARGINS.left + 105, equipoY + 20);

    doc.font('Helvetica-Bold')
       .text('Marca:', MARGINS.left + 15, equipoY + 40);
    doc.font('Helvetica')
       .text(getNombreMarca(marca), MARGINS.left + 105, equipoY + 40);

    doc.font('Helvetica-Bold')
       .text('Modelo:', MARGINS.left + 15, equipoY + 60);
    doc.font('Helvetica')
       .text(modelo || 'N/A', MARGINS.left + 105, equipoY + 60);

    yPosition += 100;

    // ==================== TRABAJO REALIZADO ====================

    doc.fontSize(12)
       .fillColor(COLORS.primary)
       .font('Helvetica-Bold')
       .text('DESCRIPCIÓN DEL SERVICIO', MARGINS.left, yPosition);

    yPosition += 20;

    // Falla reportada
    doc.fontSize(9)
       .fillColor(COLORS.text)
       .font('Helvetica-Bold')
       .text('Falla Reportada:', MARGINS.left, yPosition);

    yPosition += 15;

    const fallaTexto = falla || 'No especificada';
    const fallaHeight = doc.heightOfString(fallaTexto, { width: 510 });

    doc.rect(MARGINS.left, yPosition, 510, Math.max(fallaHeight + 20, 40))
       .fillAndStroke(COLORS.lightGray, COLORS.border);

    doc.fillColor(COLORS.text)
       .font('Helvetica')
       .fontSize(9)
       .text(fallaTexto, MARGINS.left + 10, yPosition + 10, { width: 490 });

    yPosition += Math.max(fallaHeight + 25, 45);

    // Trabajo realizado
    doc.fontSize(9)
       .fillColor(COLORS.text)
       .font('Helvetica-Bold')
       .text('Trabajo Realizado:', MARGINS.left, yPosition);

    yPosition += 15;

    const trabajoTexto = trabajo || 'No especificado';
    const trabajoHeight = doc.heightOfString(trabajoTexto, { width: 510 });

    doc.rect(MARGINS.left, yPosition, 510, Math.max(trabajoHeight + 20, 40))
       .fillAndStroke(COLORS.lightGray, COLORS.border);

    doc.fillColor(COLORS.text)
       .font('Helvetica')
       .fontSize(9)
       .text(trabajoTexto, MARGINS.left + 10, yPosition + 10, { width: 490 });

    yPosition += Math.max(trabajoHeight + 25, 45);

    // ==================== SEGUIMIENTO (SI APLICA) ====================

    if (estado === 'en_seguimiento') {
        // Verificar si necesitamos nueva página
        if (yPosition > 600) {
            doc.addPage();
            yPosition = MARGINS.top;
        }

        doc.fontSize(12)
           .fillColor(COLORS.danger)
           .font('Helvetica-Bold')
           .text('INFORMACIÓN DE SEGUIMIENTO', MARGINS.left, yPosition);

        yPosition += 20;

        // Razón
        doc.fontSize(9)
           .fillColor(COLORS.text)
           .font('Helvetica-Bold')
           .text('Razón por la que no se completó:', MARGINS.left, yPosition);

        yPosition += 15;

        const razonTexto = razon_no_completado || 'No especificada';
        const razonHeight = doc.heightOfString(razonTexto, { width: 510 });

        doc.rect(MARGINS.left, yPosition, 510, Math.max(razonHeight + 20, 40))
           .lineWidth(2)
           .strokeColor(COLORS.danger)
           .fillAndStroke('#FFE5E5', COLORS.danger);

        doc.fillColor(COLORS.text)
           .font('Helvetica')
           .fontSize(9)
           .text(razonTexto, MARGINS.left + 10, yPosition + 10, { width: 490 });

        yPosition += Math.max(razonHeight + 25, 45);

        // Piezas en espera
        doc.fontSize(9)
           .fillColor(COLORS.text)
           .font('Helvetica-Bold')
           .text('Piezas/Repuestos en espera:', MARGINS.left, yPosition);

        yPosition += 15;

        const piezasTexto = piezas_en_espera || 'No especificadas';
        const piezasHeight = doc.heightOfString(piezasTexto, { width: 510 });

        doc.rect(MARGINS.left, yPosition, 510, Math.max(piezasHeight + 20, 40))
           .lineWidth(2)
           .strokeColor(COLORS.danger)
           .fillAndStroke('#FFE5E5', COLORS.danger);

        doc.fillColor(COLORS.text)
           .font('Helvetica')
           .fontSize(9)
           .text(piezasTexto, MARGINS.left + 10, yPosition + 10, { width: 490 });

        yPosition += Math.max(piezasHeight + 25, 45);
    }

    // ==================== PARTES UTILIZADAS ====================

    // Verificar si necesitamos nueva página
    if (yPosition > 600) {
        doc.addPage();
        yPosition = MARGINS.top;
    }

    doc.fontSize(12)
       .fillColor(COLORS.primary)
       .font('Helvetica-Bold')
       .text('REFACCIONES UTILIZADAS', MARGINS.left, yPosition);

    yPosition += 20;

    if (!piezas || piezas.length === 0) {
        doc.fontSize(9)
           .fillColor(COLORS.text)
           .font('Helvetica')
           .text('No se utilizaron refacciones', MARGINS.left, yPosition);
        yPosition += 30;
    } else {
        // Encabezado de la tabla
        const tableTop = yPosition;
        const colWidths = { noParte: 110, marca: 90, cantidad: 60, descripcion: 240 };
        let xPos = MARGINS.left;

        doc.rect(MARGINS.left, tableTop, 510, 25)
           .fillAndStroke(COLORS.primary, COLORS.border);

        doc.fontSize(9)
           .fillColor('#FFFFFF')
           .font('Helvetica-Bold');

        doc.text('No. de Parte', xPos + 5, tableTop + 8, { width: colWidths.noParte });
        xPos += colWidths.noParte;
        doc.text('Marca', xPos + 5, tableTop + 8, { width: colWidths.marca });
        xPos += colWidths.marca;
        doc.text('Cant.', xPos + 5, tableTop + 8, { width: colWidths.cantidad });
        xPos += colWidths.cantidad;
        doc.text('Descripción', xPos + 5, tableTop + 8, { width: colWidths.descripcion });

        yPosition += 25;

        // Filas de datos
        piezas.forEach((pieza, index) => {
            xPos = MARGINS.left;
            const rowColor = index % 2 === 0 ? COLORS.lightGray : '#FFFFFF';

            doc.rect(MARGINS.left, yPosition, 510, 30)
               .fillAndStroke(rowColor, COLORS.border);

            doc.fontSize(8)
               .fillColor(COLORS.text)
               .font('Helvetica');

            doc.text(pieza.no_parte || 'N/A', xPos + 5, yPosition + 10, { width: colWidths.noParte - 10 });
            xPos += colWidths.noParte;
            doc.text(pieza.marca || 'N/A', xPos + 5, yPosition + 10, { width: colWidths.marca - 10 });
            xPos += colWidths.marca;
            doc.text(String(pieza.cantidad || 0), xPos + 5, yPosition + 10, { width: colWidths.cantidad - 10 });
            xPos += colWidths.cantidad;
            doc.text(pieza.descripcion || 'N/A', xPos + 5, yPosition + 10, { width: colWidths.descripcion - 10 });

            yPosition += 30;
        });

        yPosition += 10;
    }

    // ==================== FIRMAS (Nueva página solo si es necesario) ====================

    // Verificar si hay espacio suficiente para las firmas (~250px necesarios)
    if (yPosition > 480) {
        doc.addPage();
        yPosition = MARGINS.top;
    } else {
        yPosition += 20; // Espacio adicional si no es nueva página
    }

    // Declaración del cliente
    doc.fontSize(10)
       .fillColor(COLORS.text)
       .font('Helvetica')
       .text(
           'SE ME INDICÓ EL PROBLEMA DEL EQUIPO Y LA REPARACIÓN DESCRITA EN LA ORDEN DE SERVICIO. SE ME MOSTRARON LAS REFACCIONES NUEVAS A UTILIZARSE QUEDANDO EL EQUIPO FUNCIONANDO Y A MI ENTERA SATISFACCIÓN.',
           MARGINS.left + 30,
           yPosition,
           { width: 450, align: 'center' }
       );

    yPosition += 70;

    // ==================== FIRMAS ====================

    doc.fontSize(14)
       .fillColor(COLORS.primary)
       .font('Helvetica-Bold')
       .text('FIRMAS', MARGINS.left, yPosition, { width: 510, align: 'center' });

    yPosition += 30;

    const firmaWidth = 200;
    const firmaHeight = 100;
    const espacioEntreColumnas = 70;
    const xFirmaTecnico = MARGINS.left + 30;
    const xFirmaCliente = xFirmaTecnico + firmaWidth + espacioEntreColumnas;

    // Recuadro firma técnico
    doc.rect(xFirmaTecnico, yPosition, firmaWidth, firmaHeight)
       .lineWidth(1)
       .strokeColor(COLORS.border)
       .stroke();

    // Imagen firma técnico
    if (firmaTecnicoPath && fs.existsSync(firmaTecnicoPath)) {
        try {
            doc.image(firmaTecnicoPath, xFirmaTecnico + 50, yPosition + 10, {
                fit: [100, 80],
                align: 'center'
            });
        } catch (err) {
            console.log('Error cargando firma técnico:', err.message);
        }
    }

    // Recuadro firma cliente
    doc.rect(xFirmaCliente, yPosition, firmaWidth, firmaHeight)
       .lineWidth(1)
       .strokeColor(COLORS.border)
       .stroke();

    // Imagen firma cliente
    if (firmaClientePath && fs.existsSync(firmaClientePath)) {
        try {
            doc.image(firmaClientePath, xFirmaCliente + 50, yPosition + 10, {
                fit: [100, 80],
                align: 'center'
            });
        } catch (err) {
            console.log('Error cargando firma cliente:', err.message);
        }
    }

    yPosition += firmaHeight + 15;

    // Etiquetas de firmas
    doc.fontSize(10)
       .fillColor(COLORS.text)
       .font('Helvetica-Bold')
       .text('Firma del Técnico', xFirmaTecnico, yPosition, { width: firmaWidth, align: 'center' });

    doc.text('Firma del Cliente', xFirmaCliente, yPosition, { width: firmaWidth, align: 'center' });

    // ==================== PIE DE PÁGINA ====================

    const footerY = 720;

    doc.fontSize(8)
       .fillColor('#999999')
       .font('Helvetica')
       .text(
           `Generado el ${new Date().toLocaleString('es-MX')} | Orden #${folio}`,
           MARGINS.left,
           footerY,
           { width: 510, align: 'center' }
       );

    // Finalizar documento. Resolvemos hasta que el archivo terminó de escribirse:
    // antes se enviaba por correo mientras seguía a medio escribir.
    await agregarEvidenciaFotografica(doc, folio);

    doc.end();

    return new Promise((resolve, reject) => {
        writeStream.on('finish', () => resolve(rutaPDF));
        writeStream.on('error', reject);
    });
}

export { createPDF };
