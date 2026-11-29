(() => {
  const $ = selector => document.querySelector(selector);
  const tabs = [...document.querySelectorAll('[data-panel]')];
  const mapForm = $('#map-form');
  const date = value => value ? new Date(value).toLocaleString('pt-BR') : 'Sem contato registrado';
  const number = value => Number(value).toLocaleString('pt-BR');
  const directions = { IN: 'Perfiladeira → API', OUT: 'API → Webservice' };
  let leafletPromise;
  let map;
  let markers;
  let locations = [];
  let mobileLocations = [];
  let loadingLocations = false;
  let loadingObservability = false;

  function message(selector, text, error = false) {
    const element = $(selector);
    element.textContent = text;
    element.classList.toggle('error', error);
  }

  async function request(path, options) {
    const response = await fetch(path, options);
    if (response.status === 401) window.location.replace('/');
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const errors = {
        INVALID_LOCATION: 'Confira o nome e as coordenadas da localização.',
        INVALID_MACHINE_ID: 'Informe um UUID válido.',
        RATE_LIMIT: 'Limite de consultas atingido. Aguarde antes de atualizar.'
      };
      throw new Error(errors[body.code] ?? 'Não foi possível concluir a operação.');
    }
    return response.json();
  }

  function row(values) {
    const item = document.createElement('tr');
    for (const value of values) item.insertCell().textContent = value;
    return item;
  }

  function metric(label, value) {
    const card = document.createElement('div');
    const title = document.createElement('dt');
    const contents = document.createElement('dd');
    title.textContent = label;
    contents.textContent = value;
    card.append(title, contents);
    return card;
  }

  function trafficValues(item) {
    return [directions[item.direction] ?? item.direction, number(item.requests),
      item.p95_ms == null ? '—' : number(item.p95_ms) + ' ms',
      number(item.conflicts), number(item.limited), number(item.failures)];
  }

  async function loadObservability() {
    if (loadingObservability) return;
    loadingObservability = true;
    const button = $('#observability-form button');
    button.disabled = true;
    message('#observability-status', 'Consultando métricas…');
    try {
      const query = new URLSearchParams({ window: $('#time-window').value });
      const { traffic, pending, runtime, bucketMinutes } = await request('/admin/observability?' + query);
      const totals = traffic.filter(item => !item.time);
      const series = traffic.filter(item => item.time);
      $('#traffic-totals').replaceChildren(...totals.map(item => row([...trafficValues(item), number(item.balance_refusals)])));
      $('#traffic-series').replaceChildren(...series.map(item => row([date(item.time), ...trafficValues(item)])));
      $('#runtime-metrics').replaceChildren(
        metric('Eventos sem confirmação', number(pending.events)),
        metric('Lotes com eventos pendentes', number(pending.prints)),
        metric('Aguardando conexão ao banco', number(runtime.poolWaiting)),
        metric('Conexões abertas / ociosas', number(runtime.poolTotal) + ' / ' + number(runtime.poolIdle)),
        metric('Memória da instância', number(Math.round(runtime.rssBytes / 1048576)) + ' MiB'),
        metric('Tempo da instância ativa', number(Math.floor(runtime.uptimeSeconds / 60)) + ' min')
      );
      message('#observability-status', totals.length ?
        'Intervalos de ' + bucketMinutes + ' min. Os indicadores da instância são instantâneos.' :
        'Nenhuma chamada registrada neste período.');
    } catch (error) {
      message('#observability-status', error.message, true);
    } finally {
      loadingObservability = false;
      button.disabled = false;
    }
  }

  function leaflet() {
    if (!leafletPromise) {
      leafletPromise = new Promise((resolve, reject) => {
        const css = document.createElement('link');
        css.rel = 'stylesheet';
        css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
        css.crossOrigin = 'anonymous';
        css.integrity = 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=';
        const script = document.createElement('script');
        script.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
        script.crossOrigin = 'anonymous';
        script.integrity = 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=';
        const loaded = asset => new Promise((ok, fail) => {
          asset.onload = ok;
          asset.onerror = fail;
          document.head.append(asset);
        });
        Promise.all([loaded(css), loaded(script)]).then(() => resolve(window.L), () => {
          css.remove();
          script.remove();
          leafletPromise = null;
          reject(new Error('Mapa indisponível. O cadastro e a lista continuam disponíveis.'));
        });
      });
    }
    return leafletPromise;
  }

  function fillLocation(machine) {
    $('#location-id').value = machine.machine_id;
    $('#location-customer').value = machine.customer_name;
    $('#location-latitude').value = machine.latitude;
    $('#location-longitude').value = machine.longitude;
    $('#location-customer').focus();
  }

  async function drawMap() {
    try {
      const L = await leaflet();
      if ($('#machines-panel').hidden) return;
      if (!map) {
        map = L.map('map').setView([-14, -52], 4);
        const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
          maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
        }).addTo(map);
        tiles.on('tileerror', () => message('#map-status', 'O mapa-base está temporariamente indisponível.', true));
        markers = L.layerGroup().addTo(map);
        map.on('click', event => {
          $('#location-latitude').value = event.latlng.lat.toFixed(6);
          $('#location-longitude').value = L.Util.wrapNum(event.latlng.lng, [-180, 180]).toFixed(6);
        });
      }
      map.invalidateSize();
      markers.clearLayers();
      for (const machine of locations) {
        const popup = document.createElement('div');
        popup.className = 'map-popup';
        const title = document.createElement('strong');
        const description = document.createElement('p');
        title.textContent = machine.customer_name;
        description.textContent = machine.machine_id + ' · ' + date(machine.last_seen_at);
        popup.append(title, description);
        L.circleMarker([machine.latitude, machine.longitude], {
          radius: 8, color: '#16392d', weight: 2, fillColor: '#38a27c', fillOpacity: 0.9
        }).bindPopup(popup).addTo(markers);
      }
      for (const mobile of mobileLocations) {
        const popup = document.createElement('div');
        popup.className = 'map-popup';
        const title = document.createElement('strong');
        const description = document.createElement('p');
        title.textContent = mobile.customer_name || mobile.machine_id;
        description.textContent = `Celular na aprovação · ${mobile.machine_id} · ${date(mobile.captured_at)} · precisão ${number(mobile.accuracy_m)} m`;
        popup.append(title, description);
        L.circleMarker([mobile.latitude, mobile.longitude], {
          radius: 8, color: '#144985', weight: 2, fillColor: '#4798e5', fillOpacity: 0.9
        }).bindPopup(popup).addTo(markers);
      }
      const bounds = L.latLngBounds([...locations, ...mobileLocations].map(machine => [machine.latitude, machine.longitude]));
      if (bounds.isValid()) map.fitBounds(bounds, { maxZoom: 12, padding: [30, 30] });
    } catch (error) {
      message('#map-status', error.message, true);
    }
  }

  async function loadLocations() {
    if (loadingLocations) return;
    loadingLocations = true;
    $('#reload-map').disabled = true;
    try {
      const [{ machines, truncated }, mobile] = await Promise.all([
        request('/admin/machine-locations'), request('/admin/mobile-locations')
      ]);
      locations = machines;
      mobileLocations = mobile.locations;
      $('#location-list').replaceChildren(...machines.map(machine => {
        const item = row([machine.customer_name, machine.machine_id, machine.latitude,
          machine.longitude, date(machine.last_seen_at)]);
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Editar';
        button.onclick = () => fillLocation(machine);
        item.insertCell().append(button);
        return item;
      }));
      message('#map-status', truncated ? 'Exibindo as primeiras 1.000 localizações.' :
        machines.length || mobileLocations.length ? '' : 'Nenhuma localização cadastrada.');
      await drawMap();
    } catch (error) {
      message('#map-status', error.message, true);
    } finally {
      $('#reload-map').disabled = false;
      loadingLocations = false;
    }
  }

  mapForm.onsubmit = async event => {
    event.preventDefault();
    const button = mapForm.querySelector('button[type="submit"], button:not([type])');
    button.disabled = true;
    try {
      const uuid = $('#location-id').value.trim();
      const data = {
        customerName: $('#location-customer').value.trim(),
        latitude: $('#location-latitude').valueAsNumber,
        longitude: $('#location-longitude').valueAsNumber
      };
      await request('/admin/machine-locations/' + encodeURIComponent(uuid), {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
      });
      mapForm.reset();
      message('#location-status', 'Localização salva.');
      await loadLocations();
    } catch (error) {
      message('#location-status', error.message, true);
    } finally {
      button.disabled = false;
    }
  };

  $('#reload-map').onclick = loadLocations;
  $('#observability-form').onsubmit = event => {
    event.preventDefault();
    loadObservability();
  };
  for (const tab of tabs) tab.onclick = () => {
    for (const item of tabs) {
      const active = item === tab;
      item.setAttribute('aria-pressed', String(active));
      document.getElementById(item.dataset.panel).hidden = !active;
    }
    if (tab.dataset.panel === 'observability-panel') loadObservability();
    if (tab.dataset.panel === 'machines-panel') loadLocations();
  };
})();
