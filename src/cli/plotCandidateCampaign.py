"""Export the ORS candidate replay as two CSV tables and a standalone SVG."""
import csv
import json
import sys
from pathlib import Path
from xml.sax.saxutils import escape


def export_csv(path, rows):
    fields = list(dict.fromkeys(key for row in rows for key in row))
    with path.open("w", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields, lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def label(x, y, value, *, size=13, anchor="start", color="#273744"):
    return (
        f'<text x="{x:.1f}" y="{y:.1f}" font-size="{size}" '
        f'text-anchor="{anchor}" fill="{color}">{escape(str(value))}</text>'
    )


def panel(x, y, title, xlabel, ylabel, points, max_x, max_y):
    width, height = 385, 145
    left, top = x + 64, y + 39
    bottom = top + height
    content = [label(x, y + 12, title, size=17), label(left, top - 8, ylabel, size=12)]
    format_tick = lambda number: f"{number:.2f}".rstrip("0").rstrip(".")
    for tick in range(5):
        distance = tick / 4
        horizontal = left + distance * width
        vertical = bottom - distance * height
        content.extend([
            f'<path d="M {left} {vertical} h {width}" stroke="#dbe4e9"/>',
            label(left - 9, vertical + 4, format_tick(max_y * distance), size=11, anchor="end"),
            label(horizontal, bottom + 17, format_tick(max_x * distance), size=11, anchor="middle"),
        ])
    content.append(
        f'<path d="M {left} {top} v {height} h {width}" fill="none" stroke="#667984"/>'
    )
    content.append(label(left + width / 2, bottom + 37, xlabel, size=12, anchor="middle"))
    # Ring marks the recommended configuration, with the budget next to each dot.
    for index, (name, px, py) in enumerate(points):
        point_x = left + px * width / max_x
        point_y = bottom - py * height / max_y
        color = "#006653" if name == "8" else "#466e91"
        radius = 5 if name == "8" else 4
        content.append(f'<circle cx="{point_x:.1f}" cy="{point_y:.1f}" r="{radius}" fill="{color}"/>')
        if name == "8":
            content.append(f'<circle cx="{point_x:.1f}" cy="{point_y:.1f}" r="8" fill="none" stroke="{color}"/>')
        offset = (-1 if index % 2 == 0 else 1) * 13
        content.append(label(point_x, point_y + offset, name, size=11, anchor="middle", color=color))
    return content


def export_chart(path, summary):
    budgets = [(str(i), summary[f"{i}/10/8000"]) for i in [1, 3, 6, 8, 10]]
    gain = lambda row: row["meanImprovementOverV1"]
    requests = lambda row: row["calls"] / row["trips"]
    figure = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="1040" height="620" viewBox="0 0 1040 620" role="img" aria-labelledby="name description">',
        '<title id="name">Evaluación de búsqueda de rutas candidatas en Zaragoza</title>',
        '<desc id="description">Cuatro gráficos de la matriz V5 con objetivo de 10 candidatos y límite de 8 segundos. El punto marcado corresponde al presupuesto de 8 llamadas.</desc>',
        '<rect width="1040" height="620" fill="#ffffff"/>',
        '<g font-family="DejaVu Sans, sans-serif">',
        label(34, 36, "Búsqueda de rutas candidatas en Zaragoza", size=25),
        label(34, 60, "30 trayectos · 8 s de plazo · objetivo de 10 candidatos · cada punto indica el máximo de llamadas"),
    ]
    figure.extend(panel(
        32, 90, "Candidatos y calidad", "Media de candidatos únicos", "Mejora frente a V1 (puntos)",
        [(name, row["unique"], gain(row)) for name, row in budgets], 8, 2
    ))
    figure.extend(panel(
        542, 90, "Peticiones y calidad", "Total de llamadas (30 trayectos)", "Mejora frente a V1 (puntos)",
        [(name, row["calls"], gain(row)) for name, row in budgets], 240, 2
    ))
    figure.extend(panel(
        32, 341, "Latencia y calidad", "Percentil 95 estimado (s)", "Mejora frente a V1 (puntos)",
        [(name, row["p95Ms"] / 1000, gain(row)) for name, row in budgets], 8, 2
    ))
    figure.extend(panel(
        542, 341, "Cuota y capacidad", "Media de llamadas por cálculo", "Cálculos / minuto estimados",
        [(name, requests(row), 30 / requests(row)) for name, row in budgets], 8, 40
    ))
    figure.append(label(34, 599, "Capacidad estimada con 30 peticiones de ampliación por minuto. La latencia se reconstruyó con tiempos registrados.", size=11))
    figure.extend(["</g>", "</svg>"])
    path.write_text("\n".join(figure) + "\n", encoding="utf-8")


def main():
    source, output_dir = map(Path, sys.argv[1:])
    report = json.loads(source.read_text(encoding="utf-8"))
    prefix = output_dir / "route-candidates-v5"
    matrix = [
        {"variant": variant, **{key: value for key, value in metrics.items() if key != "stops"},
         **{f"stop_{reason}": count for reason, count in metrics["stops"].items()}}
        for variant, metrics in report["summary"].items()
    ]
    trips = []
    for trip in report["trips"]:
        for variant, row in trip["variants"].items():
            trips.append({
                "trip": trip["name"], "group": trip["group"], "originalIndex": trip["previous"],
                "marginMinutes": trip["margin"], "weights": "+".join(trip["weights"]),
                "variant": variant, **row
            })
    export_csv(prefix.with_name(prefix.name + "-matrix.csv"), matrix)
    export_csv(prefix.with_name(prefix.name + "-trips.csv"), trips)
    export_chart(prefix.with_suffix(".svg"), report["summary"])


if __name__ == "__main__":
    main()
