# Evaluación de candidatos de ruta

## Auditoría previa

El cliente `src/integrations/openRouteService/directionsClient.js` enviaba una petición
`POST /openrouteservice/v2/directions/foot-walking/geojson` a `api.heigit.org`. Con preferencias
pedía `target_count: 2`, `share_factor: 0.8` y `weight_factor: 1.25` o `1.4`, según el margen.
El normalizador recorría todas las features válidas. El límite venía del parámetro enviado.
`/fastest` usaba una llamada sin alternativas. `/preferred`, `/shaded` y `/recommended` comparten
Directions. El antiguo endpoint público `/weighted` ya no existe.

El cálculo cruzaba los recorridos con tramos OSM en un corredor de 5 m con índices GiST y
calculaba las sombras para el conjunto de tramos distintos de una petición. La cobertura mínima
es del 80 % y el Sol debe estar al menos a 10°. El viento usa el sentido del recorrido y la
apertura precalculada. La vegetación es la longitud próxima a árboles o dentro de zonas verdes.
La nota compara los mismos factores para cada ruta. En preferencias sencillas todos los factores
activos tienen peso 50, de modo que la penalización es su media. ADR-040 conserva los minutos
como límite estricto y exige una mejora de cinco puntos. El criterio porcentual de ADR-023 se
mantiene en las rutas heredadas.

Antes había un timeout de 8 s y gestión básica de errores en Directions, caché de Open-Meteo y
timeouts para las consultas de sombras. Faltaban la caché de Directions, el control coordinado
de su cuota, el presupuesto explícito de exploración y la deduplicación entre peticiones.

## Campaña del 1 de diciembre de 2026

Se usaron diez trayectos públicos de Zaragoza, desde Plaza de España–Plaza de los Sitios hasta
Pilar–Parque del Agua. Se cubrieron las seis combinaciones solicitadas y márgenes de 0, 2, 5, 10
y 15 min. Cada trayecto mantuvo las mismas preferencias en todas las variantes. Las condiciones
fijas fueron 15 de julio de 2026 a las 13:00 de Zaragoza y viento de 40 km/h desde 300°.
El cálculo de confort usó la base PostGIS local y Directions respondió con rutas reales.

En total se hicieron **77 peticiones efectivas**, todas HTTP 200. La campaña conjunta reutilizó
respuestas entre variantes e hizo 57 llamadas. V0 y V1 se repitieron en procesos nuevos, con
10 llamadas adicionales por variante para medir ambas en frío. El máximo observado en una
ventana móvil de 60 s fue 30. El adaptador estaba configurado con el techo de 35/1.800 y su
reserva. El plan permite 40/2.000 y renueva la cuota de 24 h a partir de la primera petición del
periodo. [FAQ de ORS](https://giscience.github.io/openrouteservice/frequently-asked-questions.html#when-and-how-does-my-quota-reset).

| Variante | Llamadas efectivas en conjunto | Recibidos / únicos / comparables en margen por trayecto | Nota de la elegida | Mejora frente a V0 | Casos que mejoran | Casos que usan la rápida | Min extra medios |
|---|---:|---|---:|---:|---:|---:|---:|
| V0, dos recorridos | 10 | 1,9 / 1,9 / 1,8 | 47,68 | 0 | 0/10 | 8/10 | 0,04 |
| V1, tres recorridos | 0 | 2,8 / 2,8 / 2,6 | 44,38 | 3,29 | 3/10 | 6/10 | 0,40 |
| V2, cambios de parámetros | 3 | 8,4 / 3,4 / 3,1 | 44,38 | 3,29 | 3/10 | 6/10 | 0,40 |
| V3, parámetros y puntos intermedios | 7 | 10,1 / 4,8 / 4,5 | 44,38 | 3,29 | 3/10 | 6/10 | 0,40 |
| V4, búsqueda adaptativa fría | 37 | 8,5 / 4,1 / 3,8 | 44,38 | 3,29 | 3/10 | 6/10 | 0,40 |
| V4, repetición con caché compartida | 0 | 9,1 / 4,5 / 4,2 | 44,38 | 3,29 | 3/10 | 6/10 | 0,40 |

La rápida promedió **49,31** en las seis filas. «Comparables en margen» incluye la rápida y
los candidatos con todas las métricas activas dentro del tiempo, antes de exigir la mejora de
cinco puntos. ORS devolvió tres recorridos en nueve trayectos y uno en Puente de Piedra–Parque Tío Jorge
con la petición inicial. Las combinaciones `(0.60, 1.40)` y `(0.70, 1.60)` fueron admitidas en
los diez trayectos y también devolvieron tres en nueve. Las 17 solicitudes con punto intermedio
de la campaña conjunta devolvieron un recorrido cada una. Esta primera campaña omite
`(0.50, 1.80)`, incorporada después para ampliar el conjunto de candidatos.

La petición de tres rutas aportó beneficios en Plaza de España–Plaza de los Sitios (13,47 puntos),
Delicias–Puerta del Carmen (7,96 puntos) y Pilar–Parque del Agua (11,51 puntos). En Puerta del
Carmen–Pilar la alternativa anterior siguió ganando. En los otros seis trayectos se mantuvo la
rápida. En Plaza de Europa–Aljafería una alternativa mejor quedó fuera del margen de 0 minutos.
V2/V3/V4 ampliaron la diversidad pero no mejoraron la nota de ninguna elección de V1.

| Medición | Media / mediana / p95 de latencia, ms | CPU media Node, ms | Mayor incremento observado de RSS Node, MiB |
|---|---|---:|---:|
| V0 fría | 1.086 / 1.060 / 1.822 | 82 | 23,2 |
| V1 fría | 1.357 / 1.078 / 3.231 | 94 | 21,7 |
| V2 con reutilización | 95 / 8 / 610 | 26 | 6,9 |
| V3 con reutilización | 547 / 207 / 2.159 | 32 | 3,7 |
| V4 fría | 2.814 / 3.168 / 4.548 | 147 | 23,9 |
| V4 con caché | 105 / 58 / 385 | 16 | 2,5 |

V2 y V3 reutilizaron consultas de las fases previas. Sus latencias no son estimaciones en frío.
En V4, la repetición evitó todas las 37 llamadas que la primera pasada necesitó. Algunas
repeticiones pudieron avanzar una fase más dentro del mismo plazo porque el primer pase ya
había llenado la caché. Los valores de CPU y RAM son del proceso Node local, medidos al inicio
y fin de cada evaluación. No estiman picos transitorios de PostGIS ni concurrencia de producción.
Con diez muestras, el p95 por rango más próximo coincide con el máximo observado.

## Segunda medición con búsqueda ampliada

Se repitieron los diez trayectos con el objetivo de diez candidatos, seis llamadas como máximo
y 6,5 s de plazo de ampliación. Se hicieron **52 solicitudes**, todas HTTP 200, con un máximo
de 28 en cualquier ventana de 60 s. La nueva combinación `(0.50, 1.80)` respondió en siete
trayectos. Devolvió tres recorridos en seis y uno en el restante.

El promedio fue de **11,6 resultados brutos, 4,6 únicos y 4,3 comparables dentro del margen**.
El máximo fue 14 resultados brutos y siete candidatos únicos. El mayor conjunto único fue
Romareda–Plaza Aragón, con siete candidatos dentro del margen. La mediana fue de 3,00 s y el
p95 de 6,49 s. La penalización media fue 44,38, igual que V1 para estos diez trayectos.

## Reproducción

Desde `backend/`, con la clave y la base de desarrollo en localhost, PostGIS con datos de
Zaragoza, vegetación y apertura ya calculadas, y migraciones al día:

```bash
node src/cli/compareRouteCandidates.js --real
node src/cli/compareRouteCandidates.js --real --v0-only
node src/cli/compareRouteCandidates.js --real --v1-only
node src/cli/compareRouteCandidates.js --real --v4-only
```

La CLI imprime JSON con los resultados por trayecto. Usa como máximo 70 llamadas por ejecución,
espacia los lotes y se detiene si observa 401, 403 o 429. Cada variante determina el tiempo
adicional y la penalización de la rápida y la elegida. Las direcciones son puntos públicos
fijos. El fichero de salida no contiene la clave.

## Configuración de producción

La configuración actual pide hasta seis llamadas (`ORS_SEARCH_MAX_CALLS=6`) para buscar diez
candidatos comparables (`ORS_SEARCH_TARGET=10`), con 6,5 s de plazo para la ampliación y dos puntos
intermedios como máximo, solicitados en llamadas separadas. Cuatro consultas de hasta tres
recorridos más dos puntos intermedios pueden entregar hasta 14 resultados brutos. Las rutas
repetidas, el margen de minutos y los datos de confort disponibles reducen ese conjunto.
El límite de seis incluye reintentos.

Se mantienen `ORS_DIRECTIONS_PER_MINUTE=35`, `ORS_DIRECTIONS_PER_DAY=1800` y
`ORS_DIRECTIONS_CONCURRENCY=2`. Para limitar el consumo a la estrategia de una llamada,
`ORS_SEARCH_MAX_CALLS=1`. En la primera campaña V1 ofreció la misma calidad de recomendación
que V4 con 10 llamadas frente a 37. Sigue pendiente medir la carga concurrente en producción.
`ORS_SEARCH_WAYPOINTS=0` permite aislar el valor de los cambios de parámetros.
La deduplicación del 95 % se probó en casos controlados y se aplicó en toda la campaña. Una
muestra mayor con calles paralelas muy cercanas serviría para ajustar su tolerancia de 5 m.

La caché de Directions guarda resultados solo en memoria durante 120 s, separada del contador
persistente de cuota. Su clave distingue origen, destino, sentido, perfil y opciones sin
incorporar cuentas ni etiquetas. La aplicación atribuye las rutas a ORS y los datos a OSM. HeiGIT
publica los resultados bajo CC BY-SA 4.0. [Aclaración de HeiGIT](https://ask.openrouteservice.org/t/free-plan-in-an-app-with-a-paid-tier-license-cc-by-sa-4-0-personal-data-and-attribution-questions/8079/2).
