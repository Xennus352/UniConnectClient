'use client';

import { useEffect, useState, type ReactNode } from 'react';

interface Column {
  key: string;
  label: string;
  render?: (value: any, row: any) => ReactNode;
}

interface DataTableProps {
  columns: Column[];
  data: any[];
  pageSize?: number;
}

export default function DataTable({ columns, data, pageSize = 10 }: DataTableProps) {
  const [page, setPage] = useState(0);

  useEffect(() => {
    setPage(0);
  }, [data.length]);

  const totalPages = Math.max(1, Math.ceil(data.length / pageSize));
  const current = Math.min(page, totalPages - 1);
  const rows = data.slice(current * pageSize, current * pageSize + pageSize);

  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse">
        <thead>
          <tr>
            {columns.map((col) => (
              <th
                key={col.key}
                className="text-left px-4 py-3 text-[11px] uppercase font-semibold tracking-[0.06em]"
                style={{
                  color: 'var(--text-light)',
                  borderBottom: '1px solid var(--divider)',
                  backgroundColor: 'var(--surface-soft)',
                }}
              >
                {col.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="row-hover-divider-cells transition-colors">
              {columns.map((col) => (
                <td
                  key={col.key}
                  className="px-4 py-3.5 text-[13.5px]"
                  style={{
                    color: 'var(--text)',
                    borderBottom: '1px solid var(--divider-soft)',
                  }}
                >
                  {col.render ? col.render(row[col.key], row) : row[col.key]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {totalPages > 1 && (
        <div
          className="flex items-center justify-between px-4 py-3 text-[12.5px]"
          style={{ borderTop: '1px solid var(--divider)', color: 'var(--text-light)' }}
        >
          <span className="tabular-nums">
            {data.length} {data.length === 1 ? 'row' : 'rows'} &middot; Page {current + 1} of {totalPages}
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              disabled={current === 0}
              className="btn btn-sm btn-outline rounded-full px-4"
            >
              Previous
            </button>
            <button
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              disabled={current === totalPages - 1}
              className="btn btn-sm btn-outline rounded-full px-4"
            >
              Next
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
