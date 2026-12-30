import { useEffect, useRef, useState } from "react";
import { Copy, Globe, Link2, X } from "lucide-react";

export function ShareDialog({ file, api, limit, onCopy, onPrivate, onClose }) {
  const dialog = useRef(null);
  const [link, setLink] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [slow, setSlow] = useState(false);
  const pending = useRef(null);
  useEffect(() => {
    const el = dialog.current;
    el.showModal();
    return () => {
      pending.current?.abort();
      el.close();
    };
  }, []);

  // The PC keeps the same tunnel between requests, so asking again resumes the wait.
  async function createLink() {
    const { signal } = pending.current = new AbortController();
    for (;;) {
      try {
        return await api.share(file.id, "POST", undefined, signal);
      } catch (err) {
        if (!err.pending) throw err;
        setSlow(true);
        await new Promise(resolve => setTimeout(resolve, 1000));
        signal.throwIfAborted();
      }
    }
  }

  async function share(method) {
    setBusy(true);
    setMessage("");
    try {
      if (method === "DELETE") {
        await api.share(file.id, method);
        setLink(null);
        setMessage("Links revoked");
      } else {
        setLink(await createLink());
      }
    } catch (err) {
      setMessage(err.message);
    } finally {
      setBusy(false);
      setSlow(false);
    }
  }

  return <dialog ref={dialog} className="share-dialog" aria-labelledby="share-title"
    onCancel={onClose}>
    <header className="preview-head">
      <div className="preview-title-block">
        <div className="preview-title" id="share-title">Share file</div>
        <div className="file-name muted">{file.name}</div>
      </div>
      <button className="icon-btn" onClick={onClose} aria-label="Close"><X size={17} /></button>
    </header>
    <div className="share-options">
      <button className="btn btn-ghost" onClick={() => { onPrivate(); onClose(); }}>
        <Link2 size={16} /> Copy Tailscale link
      </button>
      {link ? <>
        <input className="share-url mono" readOnly value={link.url} aria-label="External link" onFocus={e => e.target.select()} />
        <span className="small muted">{link.limit} {link.limit === 1 ? "visit" : "visits"} · {new Date(link.expiresAt).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}</span>
        <button className="btn btn-solid" onClick={() => onCopy(link.url, "External link copied").then(ok => setMessage(ok ? "External link copied" : "Select the link to copy it."))}>
          <Copy size={16} /> Copy external link
        </button>
      </> : <>
        <button className="btn btn-solid" disabled={busy} onClick={() => share("POST")}>
          <Globe size={16} /> {slow ? "Waiting for Cloudflare…" : busy ? "Connecting…" : "Create external link"}
        </button>
        {slow && <span className="small muted" role="status">Cloudflare is slow to publish the address. This can take several minutes. You can close this window and create the link later.</span>}
        <span className="small muted">{limit} {limit === 1 ? "visit" : "visits"} · Up to 24 h</span>
      </>}
      {message && <span role="status">{message}</span>}
      <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => share("DELETE")}>Revoke external links</button>
    </div>
  </dialog>;
}
