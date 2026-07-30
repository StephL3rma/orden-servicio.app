import pg from "pg";
import dotenv from "dotenv";

// Cargar configuración según el entorno
const configPath = process.env.NODE_ENV === 'production' ? './config.env.production' : './config.env.local';
dotenv.config({ path: configPath });

// Variables de entorno
const dbHost = process.env.DB_Host;
const dbUsuario = process.env.DB_Usuario;
const dbContraseña = process.env.DB_Password;
const dbNombre = process.env.DB_Nombre;
const dbPuerto = process.env.DB_Puerto;

// Crear Pool de conexiones (mejor para producción)
const pool = new pg.Pool({
    user: dbUsuario,
    database: dbNombre,
    password: dbContraseña,
    host: dbHost,
    port: dbPuerto,
    max: 20, // Máximo 20 conexiones simultáneas
    idleTimeoutMillis: 30000, // Cerrar conexiones inactivas después de 30s
    connectionTimeoutMillis: 2000, // Timeout de 2s para obtener conexión
});

// Event listeners
pool.on('connect', () => {
    console.log('Conexion a base de datos exitosa');
});

pool.on('error', (err) => {
    console.log('Error en pool de conexiones:', err.message);
});

export default pool;
