import type { CanvasReport } from "@goatcitadel/contracts";
import "./canvas-report.css";

export function CanvasReportRenderer({ report }: { report: CanvasReport }) {
  return (
    <div className="canvas-report">
      {report.blocks.map((block, index) => (
        <ReportBlock key={index} block={block} />
      ))}
    </div>
  );
}

function ReportBlock({ block }: { block: CanvasReport["blocks"][number] }) {
  switch (block.kind) {
    case "text":
      return <p>{block.text}</p>;
    case "metrics":
      return (
        <dl className="canvas-report-metrics">
          {block.items.map(({ label, value }, index) => (
            <div key={index}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      );
    case "table":
      return (
        <div className="canvas-report-table" role="region" aria-label="Report table" tabIndex={0}>
          <table>
            <thead>
              <tr>
                {block.columns.map((column, index) => (
                  <th key={index} scope="col">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, columnIndex) => (
                    <td key={columnIndex}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "chart": {
      const largest = Math.max(1, ...block.points.map(({ value }) => Math.abs(value)));
      return (
        <ul className="canvas-report-chart" aria-label="Report chart">
          {block.points.map(({ label, value }, index) => (
            <li key={index}>
              <span>{label}</span>
              <meter aria-hidden="true" value={Math.abs(value) / largest} />
              <span>{new Intl.NumberFormat().format(value)}</span>
            </li>
          ))}
        </ul>
      );
    }
    case "links":
      return (
        <ul className="canvas-report-links">
          {block.items.map(({ label, url }, index) => (
            <li key={index}>
              <a href={url} target="_blank" rel="noreferrer">
                {label}
              </a>
            </li>
          ))}
        </ul>
      );
  }
}
