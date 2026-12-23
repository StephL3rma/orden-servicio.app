// Lo que el tecnico escribe se guarda en su propio telefono mientras llena la
// orden. Si se queda sin senal, cierra el navegador o se le apaga el celular,
// al volver a abrir la misma orden lo recupera en vez de teclearlo otra vez.
// Solo se borra cuando la orden llega al servidor. Las fotos no caben aqui,
// pero siguen en la galeria del telefono.
(function () {
  var form = document.querySelector('form[data-borrador]');
  if (!form) return;

  var clave = 'borrador:' + form.getAttribute('data-borrador');
  var DIAS = 7;
  // Si alguna vez cambia como se guarda, los borradores viejos se tiran en vez
  // de restaurarse mal.
  var VERSION = 1;

  function campos() {
    var lista = [];
    for (var i = 0; i < form.elements.length; i++) {
      var c = form.elements[i];
      if (!c.name) continue;
      if (c.type === 'file' || c.type === 'submit' || c.type === 'button') continue;
      lista.push(c);
    }
    return lista;
  }

  // Siempre listas, incluso de un solo valor: hay campos que repiten nombre
  // (los tipos de servicio son varios ocultos llamados igual) y guardarlos
  // sueltos hacia que el ultimo pisara a los demas.
  function guardar() {
    var datos = {};
    var lista = campos();
    for (var i = 0; i < lista.length; i++) {
      var c = lista[i];
      if (!datos[c.name]) datos[c.name] = [];
      if (c.type === 'checkbox' || c.type === 'radio') {
        if (c.checked) datos[c.name].push(c.value);
      } else {
        datos[c.name].push(c.value);
      }
    }
    try {
      localStorage.setItem(clave, JSON.stringify({ v: VERSION, fecha: Date.now(), datos: datos }));
    } catch (e) {
      // Sin espacio o en modo privado: dejar de guardar es mejor que romper el
      // formulario, que es lo unico que de verdad no puede fallar.
    }
  }

  function leer() {
    var crudo;
    try {
      crudo = localStorage.getItem(clave);
    } catch (e) {
      return null;
    }
    if (!crudo) return null;
    try {
      var guardado = JSON.parse(crudo);
      if (!guardado || !guardado.datos || guardado.v !== VERSION) {
        localStorage.removeItem(clave);
        return null;
      }
      if (Date.now() - guardado.fecha > DIAS * 86400000) {
        localStorage.removeItem(clave);
        return null;
      }
      return guardado.datos;
    } catch (e) {
      localStorage.removeItem(clave);
      return null;
    }
  }

  function avisar() {
    var aviso = document.createElement('div');
    aviso.className = 'alert alert-warning d-flex align-items-center justify-content-between';
    aviso.style.marginBottom = '16px';
    var texto = document.createElement('span');
    texto.innerHTML = '<i class="bi bi-arrow-counterclockwise me-2"></i>Recuperamos lo que habias escrito en esta orden.';
    var boton = document.createElement('button');
    boton.type = 'button';
    boton.className = 'btn btn-sm btn-outline-secondary ms-3';
    boton.textContent = 'Descartar';
    boton.addEventListener('click', function () {
      try { localStorage.removeItem(clave); } catch (e) {}
      location.reload();
    });
    aviso.appendChild(texto);
    aviso.appendChild(boton);
    form.insertBefore(aviso, form.firstChild);
  }

  function restaurar() {
    var datos = leer();
    if (!datos) return;

    // Las refacciones se agregan a mano, asi que las filas no existen todavia:
    // hay que volver a crearlas antes de poder llenarlas.
    var btnParte = document.getElementById('agregarParte');
    if (btnParte) {
      var filas = 0;
      for (var nombre in datos) {
        var m = nombre.match(/^partesUtilizadas\[(\d+)\]/);
        if (m) filas = Math.max(filas, Number(m[1]) + 1);
      }
      for (var f = 0; f < filas; f++) btnParte.click();
    }

    // Los campos que repiten nombre se reparten en orden, cada uno con el valor
    // que le toca.
    var lista = campos();
    var usados = {};
    for (var i = 0; i < lista.length; i++) {
      var c = lista[i];
      var valor = datos[c.name];
      if (c.type === 'checkbox' || c.type === 'radio') {
        c.checked = !!valor && valor.indexOf(c.value) !== -1;
        continue;
      }
      if (!valor) continue;
      var n = usados[c.name] || 0;
      usados[c.name] = n + 1;
      if (n < valor.length) c.value = valor[n];
    }

    // Que se note que algo cambio solo: si no, el tecnico cree que lo escribio
    // el y no revisa que este completo.
    avisar();

    // Los campos restaurados pueden destapar secciones que arrancan escondidas.
    var eventos = ['change', 'input'];
    for (var j = 0; j < lista.length; j++) {
      for (var k = 0; k < eventos.length; k++) {
        lista[j].dispatchEvent(new Event(eventos[k], { bubbles: true }));
      }
    }
  }

  var pendiente;
  function programarGuardado() {
    clearTimeout(pendiente);
    pendiente = setTimeout(guardar, 400);
  }
  form.addEventListener('input', programarGuardado);
  form.addEventListener('change', programarGuardado);

  // La orden ya esta en el servidor: el borrador deja de hacer falta.
  window.limpiarBorrador = function () {
    clearTimeout(pendiente);
    try { localStorage.removeItem(clave); } catch (e) {}
  };

  restaurar();
})();
