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

## Configuración histórica de V4

La configuración anterior pedía hasta seis llamadas (`ORS_SEARCH_MAX_CALLS=6`) para buscar diez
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

## Campaña V5 en 30 trayectos

Se mantuvieron los diez trayectos anteriores y se añadieron veinte, hasta completar seis del
centro histórico y urbano, seis por avenidas, seis relacionados con parques, seis residenciales
y seis largos. La columna `originalIndex` identifica los diez casos previos. Se alternaron seis
preferencias y combinaciones, con márgenes de 0, 2, 5, 10 y 15 minutos. Cada comparación usó el 15 de
julio de 2026 a las 13:00 de Zaragoza y viento de 40 km/h desde 300°.

La captura hizo **245 solicitudes reales, todas HTTP 200**, con 25 como máximo en 60 segundos.
Se solicitaron los perfiles requeridos para V0 y V1, los perfiles adicionales autorizados por el
margen y 101 rutas con un punto intermedio. El máximo del proveedor es tres alternativas
solicitadas por llamada. En el perfil inicial se recibieron 84 recorridos en 30 peticiones.
Los perfiles `0.6/1.4`, `0.7/1.6`, `0.5/1.8` y `0.4/2.0` se aceptaron con
`target_count=3` y se probaron en 30, 26, 20 y 8 trayectos, respectivamente. Al aplicar primero
los perfiles de parámetros, añadieron 10, 2, 3 y 3 geometrías distintas, de las que 6, 1, 3 y 3
entraron en el margen. Los puntos intermedios aportaron 92 geometrías distintas y 91 dentro del
margen en esa misma comparación preliminar. Esta última cuenta precede al filtro de retroceso.
[Restricciones oficiales de Directions](https://giscience.github.io/openrouteservice/hosted-api-restrictions#directions-restrictions).

La comparación reprodujo las respuestas reales y evaluó las rutas completas con PostGIS local y
la función de ADR-040. Para mantener comparables las políticas sin más peticiones, se reutilizó
un conjunto fijo de puntos intermedios por trayecto. Se repitió también la estrategia V4 anterior
con su límite de seis llamadas y dos puntos intermedios. El barrido V5 combinó límites de
1, 3, 6, 8 y 10 llamadas, objetivos de 5, 10, 15 y 20 candidatos, y plazos de 3, 5, 8 y 10 s.
La latencia se reconstruyó con los tiempos registrados en Directions y los costes medidos de
asociación y confort en PostGIS. Incluye la ejecución simultánea simulada de dos consultas.
Las peticiones por política son llamadas reproducidas, independientes de las 245 de la captura.

[Resultados de cada trayecto](route-candidates-v5-trips.csv) ·
[Matriz de presupuestos](route-candidates-v5-matrix.csv) ·
[Gráficos de calidad, llamadas, latencia y capacidad](route-candidates-v5.svg).

### Resultados y configuración recomendada

| Variante | Recibidos / únicos / en margen de media | Máximo único | Nota media ↓ | Llamadas reproducidas | Mediana / p95 estimados | Ruta rápida |
|---|---|---:|---:|---:|---|---:|
| V0 | 1,90 / 1,90 / 1,73 | 2 | 50,68 | 30 | 0,60 s / 2,14 s | 24/30 |
| V1 | 2,80 / 2,80 / 2,50 | 3 | 48,46 | 30 | 0,83 s / 2,80 s | 20/30 |
| V4 | 11,60 / 4,67 / 4,20 | 7 | 47,56 | 156 | 1,93 s / 5,18 s | 18/30 |
| V5, frío | 12,00 / 6,13 / 5,63 | 10 | 47,04 | 194 | 1,92 s / 5,78 s | 16/30 |
| V5, repetición | 13,73 / 6,27 / 5,77 | 11 | 47,03 | 18 | 1,41 s / 4,90 s | 16/30 |

Con V5 frío, la rápida promedió 53,20 y la elegida bajó 3,65 puntos frente a V0, 1,42 frente a
V1 y 0,52 frente a V4. Mejoraron once trayectos frente a V0, cinco frente a V1 y dos frente a V4. En los 25
restantes frente a V1 se empató. En los cinco mejores casos frente a V1 ganó un candidato
encontrado a partir del cuarto. El tiempo adicional medio fue de 0,44 min entre los 30 trayectos.

| Trayecto | Posición del ganador | Mejora frente a V1 (puntos) |
|---|---:|---:|
| Mercado Central–La Seo | 6 | 10,27 |
| Santo Domingo–Plaza San Felipe | 5 | 6,60 |
| Vía Universitas–Plaza Roma | 4 | 8,05 |
| Parque Delicias–Castillo Palomar | 5 | 12,35 |
| Torrero–Paraíso | 6 | 5,30 |

Con diez candidatos y ocho segundos, ampliar de una a tres llamadas elevó los únicos de
2,80 a 3,93, mejoró dos recomendaciones y consumió 86 peticiones en 30 cálculos. Seis llamadas
dieron 5,50 únicos, penalización 47,22 y 159 peticiones. Ocho bajaron a 47,04 y elevaron los únicos
a 6,13. Diez dieron 6,20 únicos con la misma penalización y 14 llamadas adicionales. Subir el
objetivo de 10 a 15 o 20 tampoco mejoró la calidad para el presupuesto de ocho llamadas.
Probar primero más perfiles produjo 5,97 únicos con igual calidad y consumo que la política
recomendada. Se priorizan los puntos intermedios después del primer cambio de parámetros.

La configuración inicial recomendada es **8 llamadas, 10 candidatos, 8 s, hasta 6 puntos
intermedios y paralelismo 2**. En la repetición permitió reutilizar 131 respuestas y redujo
las llamadas de 194 a 18. Las 18 corresponden a exploración nueva por el tiempo liberado por
la caché. Con ocho llamadas, los plazos de 3, 5 y 8 s dieron la misma penalización media en
esta muestra. Sus medias de candidatos únicos fueron 5,47, 5,97 y 6,13, respectivamente.
Ocho segundos deja más tiempo para evaluar alternativas con PostGIS frío o un proveedor más
lento. Se conservan 5 s y 6 llamadas como ajustes de reducción si al validar la VM aparecen
colas persistentes. Ampliar a diez segundos produjo los mismos resultados.

La política recomendada se detuvo 16 veces por agotar las fuentes disponibles, 12 por llamadas
y dos por objetivo. Con 6,47 llamadas por cálculo frío, el presupuesto de 30 llamadas de
ampliación por minuto equivale a unos 4,6 cálculos fríos por minuto bajo demanda sostenida.
Es una estimación basada en cuota. La concurrencia efectiva depende también de Directions y
PostGIS. El reproductor alcanzó 358,5 MiB de RSS y usó 10,84 s de CPU Node durante los
65,65 s que tomó medir y procesar las geometrías de los 30 trayectos.
El proceso de evaluación cargó el registro y las 80 combinaciones. Estas cifras excluyen
los recursos de PostGIS y no representan el consumo de una petición del servidor.

### Cuota, latencia y recursos

El coordinador de PostgreSQL mantiene la ventana móvil de 60 s, el periodo diario de ORS,
el máximo de 35/1.800, una reserva de 5/100 para solicitudes básicas y dos llamadas simultáneas
por clave. Usa las cabeceras disponibles y reduce la búsqueda ante cuotas bajas y saturación.
El límite de cada cálculo incluye peticiones fallidas y reintentos. El control de carga en cada
proceso reduce el presupuesto a tres llamadas a partir de cinco búsquedas en curso y a una a
partir de diez, mientras conserva el margen global de PostgreSQL.

La prueba con ORS simulado de 20 ms usó el adaptador y el controlador de cuota reales. Todos los
usuarios recibieron al menos la ruta de referencia. Se verificaron por separado los límites
minuto/periodo, el efecto de HTTP 429 y 403, el vencimiento de caché y la coordinación por clave
entre dos instancias que usan PostgreSQL.

| Usuarios simultáneos | Peticiones efectivas al proveedor simulado | Máximo simultáneo |
|---:|---:|---:|
| 1 | 8 | 2 |
| 5 | 21 | 2 |
| 10 | 26 | 2 |
| 20 | 20 | 2 |

Las geometrías generales se guardan por perfil, coordenadas y sentido, con 120 s de caducidad,
48 entradas y un límite estimado de 4 MiB por proceso. El backend comparte solicitudes idénticas
en curso. Las rutas por un punto intermedio se reutilizan cuando coincide el punto; su búsqueda
se vuelve a orientar a las preferencias actuales. Las exposiciones solares reutilizan mediciones
por tramo y fecha/hora. La apertura se reutiliza por punto y el viento se recalcula con el
sentido y la meteorología. La cobertura, la vegetación y la apertura tienen caducidad. Una
reimportación urbana seguida de reinicio permite invalidar esas cachés inmediatamente.

### Reproducción

Usa una base local de desarrollo migrada con los datos urbanos de Zaragoza, vegetación y apertura
calculadas. La captura utiliza la clave de desarrollo, un fichero temporal en `/tmp` y respeta
25 peticiones por minuto con un techo de 300. Reanuda por trayecto si se usa la misma ruta de
salida. La reproducción y las pruebas de carga no llaman a Directions.

```bash
node src/cli/captureCandidateCampaign.js --real /tmp/weathermapz-v5-campaign.json
node src/cli/replayCandidateCampaign.js /tmp/weathermapz-v5-campaign.json /tmp/weathermapz-v5-final.json
python3 src/cli/plotCandidateCampaign.py /tmp/weathermapz-v5-final.json docs
ORS_SEARCH_LOAD_REPORT=1 npx jest --runInBand src/tests/unit/candidateMaximization.test.js
```

La captura contiene rutas públicas y tiempos. Una captura nueva puede dar resultados distintos
si cambian el grafo, el proveedor o la base urbana. La prueba conservó las mismas condiciones
solares y meteorológicas. El percentil 95 local no caracteriza el comportamiento de una VM
de producción de 1 GiB y la carga sintética no mide sus consultas espaciales concurrentes.

## Exploración por sectores V6

La búsqueda empieza con el perfil inicial de hasta tres recorridos y una segunda configuración.
PostGIS sondea nueve posiciones a ambos lados de la ruta rápida con consultas espaciales
indexadas. Ordena los puntos por confort y los distribuye por sectores a lo largo del trayecto.
Las peticiones con puntos intermedios se intercalan con perfiles más abiertos de ORS. La búsqueda
continúa tras encontrar una mejora de cinco puntos y acumula las rutas válidas de cada respuesta
hasta el objetivo, el plazo, la cuota o el presupuesto. La aplicación muestra los totales en
«Ver detalle» como recorridos distintos y recorridos dentro del margen con datos para comparar.

Para deduplicar una ruta con otra se exige al menos un 97 % de longitud dirigida compartida
en ambas, un máximo de 35 m sin correspondencia y 2,5 m de tolerancia lateral en el emparejamiento.
Los retrocesos de las rutas con puntos intermedios conservan su propio filtro.

### Comparación de presupuestos

Se capturaron 131 nuevas respuestas de ORS en doce trayectos, todas HTTP 200, con un máximo
de 25 llamadas en cualquier ventana de 60 s. Se reutilizaron los perfiles generales y se
compararon sin más llamadas reales techos de 8, 10, 12, 14 y 16 peticiones, objetivos de
10, 15, 20 y 30 candidatos, y plazos de 5, 8 y 10 s.

| Máximo de llamadas, objetivo 20 y plazo 10 s | Únicos medios | Máximo único | Nota media ↓ | Llamadas reproducidas |
|---:|---:|---:|---:|---:|
| 8 | 5,92 | 8 | 44,85 | 90 |
| 10 | 7,25 | 10 | 44,85 | 112 |
| 12 | 8,50 | 11 | 43,57 | 134 |
| 14 | 9,67 | 12 | 43,39 | 156 |
| 16 | 10,67 | 14 | 43,37 | 178 |

En esos mismos trayectos, V5 produjo 6,25 candidatos únicos de media y una penalización de
46,20. V6 mejoró seis recomendaciones, empató cinco y empeoró una. Con el presupuesto de 16
tuvo una mediana estimada de 3,72 s y un p95 de 7,59 s. Un objetivo superior a 20 dio el mismo
conjunto en esta campaña. Veinte candidatos
comparables se verificaron con ORS simulado. La prueba real con la aplicación, Mercado Central–La Seo
con «Por parques» y hasta 15 min extra, devolvió **13 candidatos comparables** en 7,37 s, con
16 peticiones. El noveno ganó.

Se eligen 16 llamadas cuando hay una sola búsqueda activa y cuota suficiente. Se reduce el techo
a 14 con dos búsquedas activas, a 6 con tres, a 3 con cinco y a 1 con diez. Los límites compartidos
siguen siendo 35 por minuto y 1.800 por periodo diario, con 5 y 100 reservadas para cálculo básico.
La tasa en frío de la campaña, 14,83 llamadas por cálculo, equivale a unos dos cálculos intensivos
por minuto bajo demanda sostenida con la misma clave. En situaciones de concurrencia la búsqueda usa
menos llamadas por cálculo. La campaña aporta una comparación local con tráfico acotado y la
latencia se reconstruye a partir de respuestas y costes espaciales observados.

| Trayecto | Únicos V5 | Únicos V6 | Comparables V6 |
|---|---:|---:|---:|
| Carmen–Pilar | 5 | 13 | 13 |
| Mercado Central–La Seo | 7 | 13 | 13 |
| Europa–Aljafería | 4 | 4 | 1 |
| Vía Universitas–Plaza Roma | 6 | 12 | 12 |
| San Francisco–Parque Grande | 5 | 14 | 14 |
| Parque Bruil–Parque Miraflores | 6 | 11 | 11 |
| Parque Delicias–Castillo Palomar | 5 | 12 | 12 |
| Torrero–Paraíso | 8 | 10 | 10 |
| Valdespartera–Montecanal | 4 | 5 | 5 |
| Delicias–Carmen | 10 | 12 | 12 |
| Arrabal–Universidad | 7 | 13 | 13 |
| Las Fuentes–Delicias | 8 | 9 | 9 |

Nueve de doce trayectos llegaron a diez candidatos únicos o más. En Mercado Central–La Seo la
preferencia controlada del experimento obtuvo una penalización 2,35 puntos mayor que V5. La
prueba en la app usó la preferencia por parques y un margen de 15 minutos. El cálculo vuelve a
medir el confort y puede recomendar otra ruta si cambian la fecha, el tiempo o las preferencias.

### Evaluación de pgRouting

La imagen oficial `pgrouting/pgrouting:17-3.5-3.8` se ejecutó en un contenedor de prueba con
1 GiB de memoria y una copia de las geometrías públicas. Los 92.204 tramos produjeron 92.099
aristas entre extremos diferentes y 65.053 vértices conectados al menos a una arista.
`pgr_connectedComponents` encontró 213 componentes. La principal contenía 63.588 vértices
(97,75 %). Se ensayó `pgr_KSP` por longitud con un corredor de 300 m alrededor de la referencia
de ORS en diez trayectos. Generó 20 caminos brutos en nueve. Tras deduplicar quedaron una media
de 10 y un máximo de 16 rutas adicionales distintas por trayecto. La consulta tardó entre 110 ms
y 1,59 s, incluida la ejecución de `psql`, antes de puntuar el confort.

En siete casos, al menos uno de los extremos de la geometría requirió un ajuste de más de 15 m.
En Valdespartera–Montecanal el ajuste inicial fue de 395,9 m. Europa–Aljafería no tuvo camino en
el corredor de prueba. Los caminos se midieron con el confort existente para evaluar interés,
con duraciones inferidas a partir de la marcha de la referencia. Los resultados incluyen
recorridos incompletos hasta los extremos solicitados. Para sustituir a ORS serían necesarios
un grafo construido desde los nodos originales de OSM, reglas de acceso y cruce peatonal,
conexión sobre aristas y duraciones e instrucciones contrastadas. La decisión actual conserva
en ORS la generación de rutas peatonales completas. [Documentación del proyecto pgRouting](https://github.com/pgRouting/pgrouting).

### Reproducción de la campaña ampliada

Los perfiles generales de doce de los trayectos existentes se reutilizan del registro de V5.
La campaña solicita solo los nuevos puntos intermedios. El archivo temporal V5 procede de la
campaña reproducida en la revisión `ee0b6a3`. La repetición usa las mismas condiciones solares
y meteorológicas para cada ruta y reconstruye latencias con el registro y PostGIS local.

```bash
node src/cli/captureCandidateCampaign.js --real /tmp/weathermapz-v6-campaign.json /tmp/weathermapz-v5-campaign.json
node src/cli/replayCandidateCampaign.js /tmp/weathermapz-v6-campaign.json /tmp/weathermapz-v6-results.json --extended
```
