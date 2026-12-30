// Skywatch configuration.
// apiBase: base URL of the proxy that forwards to adsb.lol (see worker/worker.js).
// On localhost the dev server (dev.py) provides the same API under /api.
// If apiBase is empty, the page runs in demo mode with simulated aircraft.
(function () {
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  window.SKYWATCH_CONFIG = {
    apiBase: local ? '/api' : 'https://skywatch-proxy.kobekope.workers.dev',
    routeApi: 'https://api.adsbdb.com/v0/callsign/',
    defaults: {
      lat: 50.1109, // Frankfurt city centre, example only
      lon: 8.6821,
      radiusKm: 50,
      pollSeconds: 45,
    },
  };
})();
