const canvasTecnico = document.getElementById('signature-padTecnico');
const signaturePadTecnico = new SignaturePad(canvasTecnico, {
  backgroundColor: 'rgb(255, 255, 255)',
  penColor: 'rgb(47, 144, 201)',
});

document.getElementById('clearTecnico').addEventListener('click', () => {
  signaturePadTecnico.clear();
});

////////////////////////////////////////////////////////////////////////////////////////////////////////

const canvasCliente = document.getElementById('signature-padCliente');
const signaturePadCliente = new SignaturePad(canvasCliente, {
  backgroundColor: 'rgb(255, 255, 255)',
  penColor: 'rgb(47, 144, 201)',
});


document.getElementById('clearCliente').addEventListener('click', () => {
  signaturePadCliente.clear();
});

////////////////////////////////////////////////////////////////////////////////////////////////////////

// Función para guardar firmas (será llamada desde el submit del formulario)
window.guardarFirmas = function() {
  return new Promise((resolve, reject) => {
    const signatureCliente = signaturePadCliente.toDataURL();
    const signatureTecnico = signaturePadTecnico.toDataURL();

    // Obtener el folio de la página
    const folioInput = document.querySelector('input[name="folio"]');
    const folio = folioInput ? folioInput.value : null;

    // Obtener el estado seleccionado
    const estadoCompletada = document.getElementById('estadoCompletada');
    const estadoSeguimiento = document.getElementById('estadoSeguimiento');
    const estado = estadoCompletada && estadoCompletada.checked ? 'completada' :
                   estadoSeguimiento && estadoSeguimiento.checked ? 'en_seguimiento' : 'completada';

    console.log('=== DEBUG FRONTEND FIRMAS ===');
    console.log('Folio:', folio);
    console.log('Estado completada checked?:', estadoCompletada?.checked);
    console.log('Estado seguimiento checked?:', estadoSeguimiento?.checked);
    console.log('Estado final:', estado);

    if (!folio) {
      console.error('No se encontró el folio');
      reject('No se encontró el folio');
      return;
    }

    const firmas = {
      firmaCliente: signatureCliente,
      firmaTecnico: signatureTecnico,
      folio: folio,
      estado: estado
    };

    // Envía la firma al servidor
    fetch('/guardar-firmas', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(firmas),
    })
    .then((response) => response.text())
    .then((message) => {
      console.log('Firmas guardadas:', message);
      resolve(message);
    })
    .catch((error) => {
      console.error('Error guardar firmas:', error);
      reject(error);
    });
  });
};
