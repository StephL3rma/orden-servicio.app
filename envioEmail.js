import nodemailer from "nodemailer"; //modulo para envio de correos
import dotenv from 'dotenv'; //libreria para uso de archivo .env (variables de entorono para configuraciones)

// Cargar configuración según el entorno
const configPath = process.env.NODE_ENV === 'production' ? './config.env.production' : './config.env.local';
dotenv.config({ path: configPath });

//datos prdefinidos en config.env para funcion transporter
const transporterHost= process.env.emailHost; 
const transporterPort= process.env.emailPort;
const transporterSecure= process.env.emailSecure;
const transporterAuthUser= process.env.emailAuthUser;
const transporterAuthPass= process.env.emailAuthPass;

//Programando funcion transporter para crear host de transporte de email, puerto y contraseñas
function transporter(){  //usamos modulo nodemailer para construir nuestra funcion transporter
let transporter = nodemailer.createTransport({
    host: transporterHost,
    port: transporterPort,
    secure:transporterSecure,
    auth: {
      user: transporterAuthUser,
      pass: transporterAuthPass,
    },
  });
  return transporter;
}

//datos prdefinidos en config.env para funcion mailOptions
const mailOptionsFrom= process.env.emailFrom;
const mailOptionsTo= process.env.emailTo;
const mailOptionsSubject= process.env.emailSubject;
const mailOptionsText= process.env.emailText;


//Programando funcion mailOptions para contenido de email así como emisor y receptor
function mailOptions(e, estado = 'completada', rutaPDF = './REPORTE.pdf', folio = ''){ //funcion mailOptions donde "e" es valor email de cliente, "estado" es el estado de la orden y "rutaPDF" el archivo a adjuntar
let subject = mailOptionsSubject; // Asunto por defecto
let text = mailOptionsText; // Texto por defecto

// Cambiar asunto y texto si la orden está en seguimiento
if (estado === 'en_seguimiento') {
    subject = '⚠️ Orden de Servicio en SEGUIMIENTO - Requiere atención';
    text = 'La orden de servicio ha quedado en SEGUIMIENTO. Por favor revise el PDF adjunto para más detalles sobre la razón y las piezas en espera.';
}

// Convertir string de emails separados por coma en array
const emailList = mailOptionsTo.split(',').map(email => email.trim());

let mailOptions = {
    from: mailOptionsFrom,
    to: emailList, // Usa la lista de correos del config.env
    subject: subject,
    text: text,
    attachments: [
      {
        filename: folio ? `Orden_${folio}.pdf` : 'REPORTE.pdf',
        path: rutaPDF
      }
    ]
  };
  return mailOptions;
}
export{transporter, mailOptions};
