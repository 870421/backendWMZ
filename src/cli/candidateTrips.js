// Public points in Zaragoza, with the original ten listed before the additions in each group.
const groups = {
  centro: [
    ['Carmen–Pilar', [41.6506, -0.8864], [41.6569, -0.8786], 1],
    ['España–Sitios', [41.65, -0.8819], [41.6477, -0.8775], 2],
    ['Universidad–España', [41.6424, -0.8985], [41.65, -0.8819], 10],
    ['Mercado Central–La Seo', [41.6559, -0.8827], [41.6559, -0.8752]],
    ['San Miguel–Plaza Santa Marta', [41.6483, -0.8769], [41.6549, -0.8756]],
    ['Santo Domingo–Plaza San Felipe', [41.6548, -0.8882], [41.6541, -0.8823]]
  ],
  avenidas: [
    ['Romareda–Aragón', [41.6364, -0.9009], [41.6465, -0.884], 3],
    ['Europa–Aljafería', [41.6602, -0.8934], [41.6563, -0.8965], 8],
    ['Paraíso–Plaza San Francisco', [41.6459, -0.8848], [41.6432, -0.899]],
    ['Goya–Puerta del Carmen', [41.6416, -0.8933], [41.6506, -0.8864]],
    ['Vía Universitas–Plaza Roma', [41.6451, -0.9125], [41.6499, -0.9017]],
    ['Sagasta–Paseo de las Damas', [41.6418, -0.8841], [41.6461, -0.8788]]
  ],
  parques: [
    ['San Francisco–Parque Grande', [41.6432, -0.899], [41.6338, -0.8943], 5],
    ['Pilar–Parque del Agua', [41.6569, -0.8786], [41.6724, -0.9096], 7],
    ['Puente de Piedra–Parque Tío Jorge', [41.6588, -0.8752], [41.6665, -0.8747], 9],
    ['Parque Bruil–Parque Miraflores', [41.6494, -0.8668], [41.6412, -0.8722]],
    ['Pignatelli–Parque Grande', [41.6404, -0.884], [41.634, -0.8927]],
    ['Parque Delicias–Castillo Palomar', [41.6477, -0.9156], [41.6527, -0.9106]]
  ],
  residencial: [
    ['Torrero–Paraíso', [41.6331, -0.8823], [41.6459, -0.8848], 4],
    ['Las Fuentes–San José', [41.6465, -0.8584], [41.6421, -0.8666]],
    ['Actur–Grancasa', [41.6803, -0.8877], [41.6709, -0.8923]],
    ['Delicias–Bombarda', [41.6502, -0.9073], [41.6504, -0.92]],
    ['Arrabal–Picarral', [41.6639, -0.8747], [41.6744, -0.8781]],
    ['Valdespartera–Montecanal', [41.6086, -0.9089], [41.614, -0.9304]]
  ],
  largos: [
    ['Delicias–Carmen', [41.6586, -0.912], [41.6506, -0.8864], 6],
    ['Actur–Torrero', [41.6745, -0.8918], [41.6331, -0.8823]],
    ['Oliver–Plaza España', [41.6446, -0.9303], [41.65, -0.8819]],
    ['Arrabal–Universidad', [41.669, -0.87], [41.6432, -0.899]],
    ['Las Fuentes–Delicias', [41.6443, -0.8566], [41.6586, -0.912]],
    ['Almozara–Parque Grande', [41.6632, -0.9023], [41.6338, -0.8943]]
  ]
};

const WEIGHTS = [
  { shade: 50 },
  { sun: 50 },
  { wind: 50 },
  { vegetation: 50 },
  { shade: 50, vegetation: 50 },
  { shade: 50, wind: 50, vegetation: 50 }
];
const OLD_MINUTES = [5, 2, 5, 10, 5, 15, 10, 0, 5, 2];
const NEW_MINUTES = [2, 5, 10, 15, 0, 5];
const WEATHER = { speedKmh: 40, directionDeg: 300 };
const point = ([lat, lng]) => ({ lat, lng });

const trips = Object.entries(groups).flatMap(([group, entries], groupIndex) =>
  entries.map(([name, origin, destination, previous], index) => {
    const preference = previous ? previous - 1 : groupIndex + index;
    return {
      name,
      group,
      previous: previous ?? null,
      input: {
        origin: point(origin),
        destination: point(destination),
        date: '2026-07-15',
        time: '13:00',
        timeZone: 'Europe/Madrid',
        wind: WEATHER,
        weights: WEIGHTS[preference % WEIGHTS.length],
        extraMinutes: previous
          ? OLD_MINUTES[preference]
          : NEW_MINUTES[preference % NEW_MINUTES.length]
      }
    };
  })
);

module.exports = { trips, WEATHER };
