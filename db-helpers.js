import db from "./db.js";

// Helper para queries SELECT con retry automático
export async function queryWithRetry(sql, params, maxRetries = 3) {
    let lastError;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const result = await db.query(sql, params);
            return result; // ✅ Funcionó
        } catch (err) {
            lastError = err;

            // Solo reintentar si es error de conexión
            const isConnectionError =
                err.code === 'ECONNREFUSED' ||
                err.code === 'ETIMEDOUT' ||
                err.code === 'ENOTFOUND' ||
                err.message.includes('Connection terminated');

            if (!isConnectionError || attempt === maxRetries) {
                throw err; // No reintentar, lanzar error
            }

            // Esperar antes de reintentar (exponential backoff)
            const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
            console.log(`Retry ${attempt}/${maxRetries} en ${delay}ms...`);
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }

    throw lastError;
}

// Helper para queries SELECT simples (sin modificar callbacks)
export function querySelectSafe(sql, params, callback) {
    queryWithRetry(sql, params)
        .then(result => callback(null, result))
        .catch(err => callback(err));
}

// Transacción segura con rollback automático
export async function transaction(callback) {
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        const result = await callback(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

// Ejemplo de uso:
// const ordenId = await transaction(async (client) => {
//     const orden = await client.query('INSERT INTO ordenes (...) VALUES (...) RETURNING id');
//     await client.query('UPDATE clientes SET saldo = saldo - $1 WHERE id=$2', [total, clienteId]);
//     return orden.rows[0].id;
// });
