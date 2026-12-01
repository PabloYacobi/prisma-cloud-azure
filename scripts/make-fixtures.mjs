// Generates offline RSS fixtures (one file per outlet domain) so the whole
// pipeline can run with no internet: FEED_FIXTURE_DIR=test/fixtures.
// Three "events" are covered by many outlets with differently worded headlines,
// plus outlet-specific noise, so clustering has real work to do.
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFileSync } from 'node:fs';

const feeds = JSON.parse(readFileSync(new URL('../src/feeds.json', import.meta.url)));
const out = new URL('../test/fixtures/', import.meta.url);
mkdirSync(out, { recursive: true });

const events = [
  { slug: 'bce', v: [
    'El BCE baja los tipos de interés un cuarto de punto hasta el 1,75%',
    'El Banco Central Europeo recorta los tipos de interés al 1,75%',
    'Lagarde anuncia una nueva bajada de tipos de interés del BCE',
    'El BCE rebaja otra vez los tipos de interés: quedan en el 1,75%',
  ], s: [
    'El Consejo de Gobierno del Banco Central Europeo decidió recortar 25 puntos básicos los tipos de interés por la moderación de la inflación en la eurozona.',
    'La presidenta del BCE, Christine Lagarde, no descartó nuevas bajadas si la inflación sigue por debajo del objetivo del 2%.',
    'La rebaja abarata las hipotecas variables referenciadas al euríbor a partir de las próximas revisiones.',
  ] },
  { slug: 'dana', v: [
    'La AEMET activa el aviso rojo por lluvias torrenciales en Valencia',
    'Aviso rojo de la AEMET en Valencia por lluvias torrenciales',
    'Valencia, en alerta roja: la AEMET prevé lluvias torrenciales esta noche',
  ], s: [
    'La Agencia Estatal de Meteorología elevó a rojo el aviso por lluvias torrenciales en el litoral de Valencia, con acumulados de hasta 180 litros por metro cuadrado.',
    'La Generalitat suspendió las clases presenciales en los municipios afectados por el aviso rojo de lluvias.',
    'Protección Civil envió una alerta a los móviles de la zona pidiendo evitar desplazamientos por las lluvias torrenciales.',
  ] },
  { slug: 'elecciones-chile', v: [
    'Chile celebra la segunda vuelta de las elecciones presidenciales',
    'Segunda vuelta presidencial en Chile: los chilenos vuelven a las urnas',
    'Elecciones presidenciales en Chile: arranca la segunda vuelta',
  ], s: [
    'Más de quince millones de chilenos están llamados a las urnas en la segunda vuelta de las elecciones presidenciales.',
    'El voto es obligatorio en Chile y los colegios electorales cierran a las 18:00 hora local de la segunda vuelta.',
    'El Servicio Electoral de Chile prevé ofrecer los primeros resultados de las elecciones presidenciales dos horas después del cierre.',
  ] },
];

// Outlet-specific filler: built from disjoint words so no two outlets share it.
const vocab = ('receta lentejas horóscopo sagitario liga balonmano series streaming factura gasolina pasaporte renovar rutas pirineo ' +
  'calendario festivos museo prado concierto rosalía bolsa ibex vivienda alquiler universidad selectividad tráfico puente ' +
  'teatro estreno ciclismo vuelta tenis alcaraz cine goya moda pasarela coches eléctricos móviles baterías vacunas gripe ' +
  'turismo canarias aeropuerto barajas incendio forestal sequía embalses vendimia rioja astronomía eclipse museos noche ' +
  'videojuegos consolas libros feria lotería navidad mercado navideño huelga metro pensiones revalorización becas erasmus ' +
  'pádel torneo maratón valencia ópera liceo fútbol femenino arte urbano mural parques naturales doñana surf cantabria').split(' ');
const noiseFor = i => [0, 1, 2].map(k => vocab[(i * 3 + k) % vocab.length]).join(' ');

const now = Date.now();
const domains = [...new Set(feeds.map(f => new URL(f.url).hostname.replace(/^www\./, '')))];
domains.forEach((domain, i) => {
  const items = [];
  events.forEach((e, k) => {
    if ((i + k) % 5 === 4) return; // not every outlet covers every event
    const title = e.v[(i + k) % e.v.length];
    items.push({ title, link: `https://${domain}/${e.slug}-${i}`, desc: e.s[(i * 7 + k) % e.s.length], at: now - (k * 37 + i) * 60_000 });
  });
  items.push({ title: `Especial ${noiseFor(i)}`, link: `https://${domain}/varios-${i}`, desc: `Contenido de servicio sobre ${noiseFor(i)}.`, at: now - i * 90_000 });
  const xml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${domain}</title>${items.map(it =>
    `<item><title><![CDATA[${it.title}]]></title><link>${it.link}</link><description><![CDATA[<p>${it.desc}</p>]]></description><pubDate>${new Date(it.at).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`;
  writeFileSync(new URL(`${domain}.xml`, out), xml);
});
console.log(`wrote ${domains.length} fixture feeds`);
