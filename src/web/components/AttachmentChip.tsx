import * as api from "../api";
import { Icon } from "./icons";

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** A file staged in the composer: uploading, ready, or failed. */
export interface StagedFile {
  key: number;
  name: string;
  size: number;
  status: "uploading" | "ready" | "error";
  attachment?: api.StagedAttachment;
  error?: string;
}

export function StagedChip({ file, onRemove, disabled }: { file: StagedFile; onRemove: (key: number) => void; disabled?: boolean }) {
  const stateText = file.status === "uploading" ? "Uploading…" : file.status === "error" ? "Failed" : "Ready";
  return (
    <li className={`att-chip att-${file.status}`} aria-busy={file.status === "uploading" || undefined} data-status={file.status}>
      <span className="att-icon" aria-hidden="true">
        {file.status === "uploading" ? <span className="att-spinner" /> : <Icon name={file.status === "error" ? "alert" : "file"} size={16} />}
      </span>
      <span className="att-main">
        <span className="att-name" title={file.name}>{file.name}</span>
        <span className="att-meta">{formatSize(file.size)} · {stateText}</span>
        {file.error && <span className="att-err">{file.error}</span>}
      </span>
      <button type="button" className="att-remove" aria-label={`Remove ${file.name}`} disabled={disabled} onClick={() => onRemove(file.key)}>
        <Icon name="x" size={16} />
      </button>
    </li>
  );
}

/** Attachments on a sent (or sending) message: image thumbnails and file chips that open or download. */
export function SentAttachments({ items }: { items: api.AttachmentRef[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="att-sent" aria-label="Attachments">
      {items.map((a) => (
        <li key={a.id}>
          {a.kind === "image" ? (
            <a className="att-thumb" href={api.attachmentUrl(a.id)} target="_blank" rel="noopener noreferrer" title={a.name}>
              <img src={api.attachmentUrl(a.id)} alt={a.name} loading="lazy" />
            </a>
          ) : (
            <a className="att-file" href={api.attachmentUrl(a.id)} title={a.name}
              {...(a.kind === "pdf" ? { download: a.name } : { target: "_blank", rel: "noopener noreferrer" })}>
              <Icon name="file" size={16} />
              <span className="att-name">{a.name}</span>
              <span className="att-meta">{formatSize(a.sizeBytes)}</span>
            </a>
          )}
        </li>
      ))}
    </ul>
  );
}
