"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Archive, ChevronRight, Copy, Download, File, FileCode2, FilePlus2, Folder,
  FolderOpen, FolderPlus, Home, KeyRound, LoaderCircle, Pencil, RefreshCw, Scissors,
  Save, Search, Trash2, Upload, X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CodeEditor, languageForFile } from "@/components/ui/code-editor";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { useDialogFocus } from "@/components/ui/use-dialog-focus";

function BusyOverlay({ message }: { message: string }) {
  return (
    <div className="fixed inset-0 z-[90] grid place-items-center bg-white/65 backdrop-blur-[1px]" role="status" aria-live="polite">
      <div className="flex w-72 flex-col gap-3 rounded-xl border border-slate-200 bg-white px-5 py-4 font-medium text-slate-700 shadow-lg">
        <div className="flex items-center gap-3">
          <LoaderCircle className="h-5 w-5 animate-spin text-panel-600" />
          {message}
        </div>
        <p className="text-xs font-normal text-slate-500">Please wait. This operation does not report measured progress.</p>
      </div>
    </div>
  );
}

export type FileManagerItem = {
  name: string; type: "file" | "directory"; size: number; modified: string; permissions?: string;
};
export type FileManagerData = { path: string; relativePath?: string; items?: FileManagerItem[] };
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;

function formatSize(bytes: number) {
  if (!bytes) return "—";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`;
}

const dateFormatter = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  timeZone: "UTC", timeZoneName: "short",
});

function formatModified(value: string) {
  return value ? dateFormatter.format(new Date(value)) : "—";
}

// Resolves a destination the user typed ("." current, ".." parent, nested or
// absolute-looking paths) against the current folder into the home-relative
// path the server expects. Missing folders are created server-side.
function resolveDestination(current: string, input: string) {
  const parts = current ? current.split("/") : [];
  for (const segment of input.replace(/\\/g, "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.join("/");
}

export function FileManager({ domain, initialData, canWrite, apiBase = "" }: { domain: string; initialData: FileManagerData; canWrite: boolean; apiBase?: string }) {
  const [data, setData] = useState(initialData);
  const [busy, setBusy] = useState<string | false>(false);
  const [search, setSearch] = useState("");
  const [modal, setModal] = useState<null | { kind: "file" | "folder" | "rename" | "edit" | "permissions" | "compress" | "extract"; name?: string; content?: string; originalContent?: string; value?: string }>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [menu, setMenu] = useState<null | { x: number; y: number; item: FileManagerItem }>(null);
  const [clipboard, setClipboard] = useState<null | { source: string; mode: "copy" | "cut" }>(null);
  const [confirmAction, setConfirmAction] = useState<{ title: string; message: string; onConfirm: () => void } | null>(null);
  const [uploadIssues, setUploadIssues] = useState<Array<{ file: File; reason: string; kind: "failed" | "skipped" }>>([]);
  const uploadRef = useRef<HTMLInputElement>(null);
  const allowNavigationRef = useRef(false);
  const current = data.relativePath ?? "";
  const items = useMemo(() => (data.items ?? []).filter((item) => item.name.toLowerCase().includes(search.toLowerCase())), [data.items, search]);
  const editorDirty = modal?.kind === "edit" && modal.content !== modal.originalContent;
  const modalRef = useDialogFocus(closeModal, Boolean(modal));
  useEffect(() => {
    const close = () => setMenu(null);
    window.addEventListener("click", close);
    window.addEventListener("blur", close);
    return () => { window.removeEventListener("click", close); window.removeEventListener("blur", close); };
  }, []);
  useEffect(() => {
    if (!editorDirty) return;
    const preventUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", preventUnload);
    const protectNavigation = (event: MouseEvent) => {
      if (allowNavigationRef.current) { allowNavigationRef.current = false; return; }
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!link || link.target === "_blank" || link.hasAttribute("download")) return;
      const destination = new URL(link.href, window.location.href);
      if (destination.origin !== window.location.origin || destination.pathname === window.location.pathname) return;
      event.preventDefault();
      event.stopPropagation();
      setConfirmAction({
        title: "Discard unsaved changes?",
        message: `Your changes to ${modal?.name ?? "this file"} have not been saved.`,
        onConfirm: () => {
          allowNavigationRef.current = true;
          setConfirmAction(null);
          setModal(null);
          link.click();
        },
      });
    };
    document.addEventListener("click", protectNavigation, true);
    return () => {
      window.removeEventListener("beforeunload", preventUnload);
      document.removeEventListener("click", protectNavigation, true);
    };
  }, [editorDirty, modal?.name]);

  function closeModal() {
    if (!modal) return;
    if (!editorDirty) { setModal(null); return; }
    setConfirmAction({
      title: "Discard unsaved changes?",
      message: `Your changes to ${modal.name ?? "this file"} have not been saved.`,
      onConfirm: () => { setConfirmAction(null); setModal(null); },
    });
  }

  async function request(input: Record<string, unknown>, success?: string, loadingMessage?: string) {
    setBusy(loadingMessage || "Working…");
    try {
      const response = await fetch(`${apiBase}/api/sites/${encodeURIComponent(domain)}/sections/file-manager`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
      });
      if (response.status === 413) throw new Error("The upload is too large. Files must be 64 MiB or smaller.");
      const result = await response.json();
      if (!result.success) throw new Error(result.error?.message || "File operation failed.");
      if (result.data?.items) setData(result.data);
      if (success) toast.success(success);
      return { ok: true as const, data: result.data as FileManagerData & { content?: string } };
    } catch (error) {
      const message = error instanceof Error ? error.message : "File operation failed.";
      toast.error(message);
      return { ok: false as const, error: message };
    } finally { setBusy(false); }
  }
  function browse(path: string) { void request({ action: "list", path }); }
  async function open(item: FileManagerItem) {
    const path = [current, item.name].filter(Boolean).join("/");
    if (item.type === "directory") return browse(path);
    const result = await request({ action: "read", path });
    if (result.ok && result.data?.content !== undefined) setModal({ kind: "edit", name: item.name, content: result.data.content, originalContent: result.data.content });
  }
  async function download(item: FileManagerItem) {
    const result = await request({ action: "read", path: [current, item.name].filter(Boolean).join("/"), encoding: "base64" });
    if (!result.ok || result.data?.content === undefined) return;
    const bytes = Uint8Array.from(atob(result.data.content), (char) => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes]));
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = item.name; anchor.click(); URL.revokeObjectURL(url);
  }
  async function remove(item: FileManagerItem) {
    setConfirmAction({
      title: "Delete item",
      message: `Are you sure you want to delete ${item.name}${item.type === "directory" ? " and everything inside it" : ""}?`,
      onConfirm: async () => {
        setConfirmAction(null);
        await request({ action: "delete", path: current, name: item.name }, "Deleted");
      }
    });
  }
  function readUpload(file: File) {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
      reader.onerror = () => reject(new Error("The browser could not read this file."));
      reader.onabort = () => reject(new Error("File reading was cancelled."));
      reader.readAsDataURL(file);
    });
  }
  async function uploadFiles(files: File[]) {
    if (!files.length) return;
    let succeeded = 0;
    const issues: Array<{ file: File; reason: string; kind: "failed" | "skipped" }> = [];
    for (const file of files) {
      if (file.size > MAX_UPLOAD_BYTES) {
        issues.push({ file, kind: "skipped", reason: "Larger than the 64 MiB limit" });
        continue;
      }
      try {
        const content = await readUpload(file);
        const result = await request({ action: "upload", path: current, name: file.name, content });
        if (result.ok) succeeded += 1;
        else issues.push({ file, kind: "failed", reason: result.error });
      } catch (error) {
        issues.push({ file, kind: "failed", reason: error instanceof Error ? error.message : "The browser could not read this file." });
      }
    }
    setUploadIssues(issues);
    if (succeeded) await request({ action: "list", path: current });
    const failed = issues.filter((issue) => issue.kind === "failed").length;
    const skipped = issues.length - failed;
    const summary = `${succeeded} uploaded, ${failed} failed, ${skipped} skipped`;
    if (issues.length) toast.warning(summary);
    else toast.success(summary);
  }
  const crumbs = current ? current.split("/") : [];
  async function itemAction(action: string, item: FileManagerItem, extra: Record<string, unknown> = {}, message?: string) {
    await request({ action, path: current, name: item.name, ...extra }, message);
    setMenu(null);
  }
  function showMenu(event: React.MouseEvent, item: FileManagerItem) {
    event.preventDefault(); setSelected(item.name);
    setMenu({ x: event.clientX, y: event.clientY, item });
  }
  // Positions the context menu once it has rendered: the menu height varies
  // with the item type, so clamp against its real size to keep it on screen.
  function placeMenu(node: HTMLDivElement | null) {
    if (!node || !menu) return;
    const rect = node.getBoundingClientRect();
    node.style.left = `${Math.max(8, Math.min(menu.x, window.innerWidth - rect.width - 8))}px`;
    node.style.top = `${Math.max(8, Math.min(menu.y, window.innerHeight - rect.height - 8))}px`;
    node.style.visibility = "visible";
  }

  return <section className="overflow-hidden rounded-2xl border border-white/60 bg-white/70 shadow-card backdrop-blur-md">
    <div className="border-b border-slate-200/70 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2"><FolderOpen className="h-5 w-5 text-panel-600" /><div><h2 className="font-bold">Website files</h2><p className="max-w-md truncate text-xs text-slate-500">{data.path}</p></div></div>
        {canWrite && <div className="flex flex-wrap gap-2">
          <input ref={uploadRef} type="file" multiple className="hidden" onChange={(e) => { void uploadFiles(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
          <Button variant="outline" onClick={() => uploadRef.current?.click()}><Upload className="h-4 w-4" /> Upload</Button>
          <Button variant="outline" onClick={() => setModal({ kind: "file" })}><FilePlus2 className="h-4 w-4" /> New file</Button>
          <Button onClick={() => setModal({ kind: "folder" })}><FolderPlus className="h-4 w-4" /> New folder</Button>
        </div>}
      </div>
      {!canWrite && <p className="mt-3 text-sm text-slate-600" role="status">Read-only access shows this folder snapshot. Browsing, downloads, and file changes require website-write access.</p>}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        {canWrite && <nav className="flex min-w-0 items-center text-sm text-slate-600">
          <button onClick={() => browse("")} className="rounded p-1 hover:bg-slate-100" aria-label="User home"><Home className="h-4 w-4" /></button>
          {crumbs.map((crumb, i) => <span key={`${crumb}-${i}`} className="flex min-w-0 items-center"><ChevronRight className="h-4 w-4 text-slate-300" /><button className="max-w-40 truncate rounded px-1.5 py-1 hover:bg-slate-100" onClick={() => browse(crumbs.slice(0, i + 1).join("/"))}>{crumb}</button></span>)}
        </nav>}
        <div className="flex w-full items-center gap-2 sm:w-auto"><div className="relative flex-1 sm:flex-none"><Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-400" /><Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search this folder" className="w-full pl-9 sm:w-56" /></div>{canWrite && <Button variant="ghost" size="icon" onClick={() => browse(current)} aria-label="Refresh"><RefreshCw className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} /></Button>}</div>
      </div>
    </div>
    {uploadIssues.length > 0 && (
      <div className="border-b border-amber-200 bg-amber-50 px-5 py-3 text-sm text-amber-950" role="status">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="font-semibold">Some files were not uploaded</p>
            <ul className="mt-1 list-disc pl-5 text-xs">
              {uploadIssues.map((issue) => <li key={`${issue.kind}:${issue.file.name}`}>{issue.file.name}: {issue.reason}</li>)}
            </ul>
          </div>
          {uploadIssues.some((issue) => issue.kind === "failed") && (
            <Button variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => void uploadFiles(uploadIssues.filter((issue) => issue.kind === "failed").map((issue) => issue.file))}>
              Retry failed
            </Button>
          )}
        </div>
      </div>
    )}
    <div className="relative min-h-[420px] overflow-x-auto">
      {busy && createPortal(<BusyOverlay message={busy} />, document.body)}
      <table className="w-full select-none text-left text-sm"><thead className="border-b bg-slate-50/70 text-xs uppercase tracking-wide text-slate-500"><tr><th className="px-5 py-3 font-semibold">Name</th><th className="hidden px-4 py-3 font-semibold sm:table-cell">Size</th><th className="hidden px-4 py-3 font-semibold lg:table-cell">Permissions</th><th className="hidden px-4 py-3 font-semibold md:table-cell">Modified</th><th className="px-4 py-3 text-right font-semibold">Actions</th></tr></thead>
        <tbody className="divide-y divide-slate-100">{current && canWrite && <tr className="cursor-default hover:bg-panel-50/40" onDoubleClick={() => browse(crumbs.slice(0, -1).join("/"))}><td className="px-5 py-3" colSpan={5}><div className="flex items-center gap-3 font-medium"><Folder className="h-5 w-5 fill-slate-100 text-slate-400" />..</div></td></tr>}
          {items.map((item) => <tr key={item.name} onClick={() => setSelected(item.name)} onDoubleClick={() => canWrite && void open(item)} onContextMenu={(event) => canWrite && showMenu(event, item)} className={`cursor-default ${selected === item.name ? "bg-panel-50 ring-1 ring-inset ring-panel-200" : "hover:bg-panel-50/40"}`}><td className="px-5 py-3"><div className="flex max-w-md items-center gap-3 font-medium text-ink"><span className="rounded-lg bg-slate-100 p-2">{item.type === "directory" ? <Folder className="h-5 w-5 fill-amber-100 text-amber-500" /> : <FileCode2 className="h-5 w-5 text-panel-600" />}</span><span className="truncate">{item.name}</span></div></td><td className="hidden px-4 py-3 text-slate-500 sm:table-cell">{item.type === "directory" ? "—" : formatSize(item.size)}</td><td className="hidden px-4 py-3 font-mono text-xs text-slate-500 lg:table-cell">{item.permissions ?? "—"}</td><td className="hidden px-4 py-3 text-slate-500 md:table-cell">{formatModified(item.modified)}</td><td className="px-4 py-3">{canWrite ? <div className="flex justify-end gap-1"><Button variant="ghost" size="sm" onClick={(event) => { event.stopPropagation(); void open(item); }}>Open</Button><Button variant="ghost" size="sm" aria-label={`Actions for ${item.name}`} onClick={(event) => { event.stopPropagation(); const rect = event.currentTarget.getBoundingClientRect(); setSelected(item.name); setMenu({ x: rect.right - 208, y: rect.bottom + 4, item }); }}>Actions</Button></div> : <div className="text-right text-slate-400">—</div>}</td></tr>)}
        </tbody></table>
      {!items.length && <div className="flex flex-col items-center py-20 text-slate-400"><File className="mb-3 h-10 w-10" /><p className="font-medium">{search ? "No matching files" : "This folder is empty"}</p></div>}
    </div>
    {menu && canWrite && createPortal(<div ref={placeMenu} style={{ left: menu.x, top: menu.y, visibility: "hidden" }} className="fixed z-[85] w-52 overflow-hidden rounded-xl border border-slate-200 bg-white py-1 text-sm shadow-2xl" onClick={(e) => e.stopPropagation()}>
      <MenuButton icon={<FolderOpen />} label="Open" onClick={() => void open(menu.item)} />
      {menu.item.type === "file" && <><MenuButton icon={<Pencil />} label="Edit" onClick={() => void open(menu.item)} /><MenuButton icon={<Download />} label="Download" onClick={() => void download(menu.item)} /></>}
      <div className="my-1 border-t" /><MenuButton icon={<Pencil />} label="Rename" onClick={() => { setModal({ kind: "rename", name: menu.item.name }); setMenu(null); }} />
      <MenuButton icon={<Copy />} label="Copy" onClick={() => { setClipboard({ source: [current, menu.item.name].filter(Boolean).join("/"), mode: "copy" }); setMenu(null); toast.success("Copied to clipboard"); }} />
      <MenuButton icon={<Scissors />} label="Cut" onClick={() => { setClipboard({ source: [current, menu.item.name].filter(Boolean).join("/"), mode: "cut" }); setMenu(null); toast.success("Ready to move"); }} />
      {clipboard && menu.item.type === "directory" && <MenuButton icon={<Copy />} label="Paste into folder" onClick={async () => { await request({ action: "paste", path: [current, menu.item.name].filter(Boolean).join("/"), source: clipboard.source, mode: clipboard.mode }, "Pasted"); if (clipboard.mode === "cut") setClipboard(null); setMenu(null); }} />}
      {menu.item.type === "file" && <MenuButton icon={<Copy />} label="Duplicate" onClick={() => void itemAction("duplicate", menu.item, {}, "Duplicated")} />}
      <MenuButton icon={<Archive />} label="Compress" onClick={() => { setModal({ kind: "compress", name: menu.item.name, value: `${menu.item.name}.zip` }); setMenu(null); }} />
      {menu.item.type === "file" && /.*\.(zip|7z|rar)$/i.test(menu.item.name) && <MenuButton icon={<Archive />} label="Extract" onClick={() => { setModal({ kind: "extract", name: menu.item.name, value: current || "." }); setMenu(null); }} />}
      <MenuButton icon={<KeyRound />} label="Change permissions" onClick={() => { setModal({ kind: "permissions", name: menu.item.name, value: menu.item.permissions ?? "0755" }); setMenu(null); }} />
      <div className="my-1 border-t" /><MenuButton danger icon={<Trash2 />} label="Delete" onClick={() => { setMenu(null); void remove(menu.item); }} />
    </div>, document.body)}
    {modal && createPortal(<div ref={modalRef} role="dialog" aria-modal="true" aria-label={modal.kind === "edit" ? `Edit ${modal.name}` : `${modal.kind} file dialog`} className="fixed inset-0 z-[80] flex items-center justify-center overflow-y-auto bg-slate-950/40 p-4 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget) closeModal(); }}><form className={`my-auto w-full max-h-[calc(100vh-2rem)] overflow-hidden rounded-2xl bg-white p-5 shadow-2xl ${modal.kind === "edit" ? "max-w-6xl" : "max-w-md"}`} onSubmit={async (e) => { e.preventDefault(); const form = new FormData(e.currentTarget); const name = String(form.get("name") ?? modal.name ?? ""); const content = String(form.get("content") ?? ""); let completed = true; if (modal.kind === "rename") await request({ action: "rename", path: current, name: modal.name, newName: name }, "Renamed"); else if (modal.kind === "edit") completed = (await request({ action: "save-file", path: current, name: modal.name, content }, "File saved", "Saving file…")).ok; else if (modal.kind === "permissions") await request({ action: "chmod", path: current, name: modal.name, mode: name }, "Permissions changed"); else if (modal.kind === "compress") await request({ action: "compress", path: current, name: modal.name, archiveName: name }, "Archive created", "Compressing archive…"); else if (modal.kind === "extract") await request({ action: "extract", path: current, name: modal.name, extractTo: resolveDestination(current, name) }, "Archive extracted", "Extracting files…"); else await request({ action: modal.kind === "file" ? "new-file" : "new-folder", path: current, name }, `${modal.kind === "file" ? "File" : "Folder"} created`); if (completed) setModal(null); }}>
      <div className="mb-4 flex items-center justify-between gap-4"><div><h3 className="text-lg font-bold capitalize">{modal.kind === "edit" ? `Edit ${modal.name}` : `${modal.kind} ${modal.kind === "rename" || modal.kind === "extract" || modal.kind === "compress" ? modal.name : ""}`}</h3>{modal.kind === "edit" && <p className={`mt-1 flex items-center gap-2 text-xs font-medium ${modal.content === modal.originalContent ? "text-emerald-600" : "text-amber-600"}`}>{busy ? <><LoaderCircle className="h-3.5 w-3.5 animate-spin" />Saving…</> : modal.content === modal.originalContent ? <><span className="h-2 w-2 rounded-full bg-emerald-500" />Saved</> : <><span className="h-2 w-2 rounded-full bg-amber-500" />Unsaved changes</>}</p>}</div><button type="button" aria-label="Close file dialog" onClick={closeModal}><X className="h-5 w-5" /></button></div>
      {modal.kind === "edit" ? <><input type="hidden" name="content" value={modal.content ?? ""} /><CodeEditor value={modal.content ?? ""} onChange={(content) => setModal((currentModal) => currentModal?.kind === "edit" ? { ...currentModal, content } : currentModal)} language={languageForFile(modal.name ?? "")} height="60vh" ariaLabel={`Edit ${modal.name}`} /></> : <><Input name="name" defaultValue={modal.kind === "rename" ? modal.name : modal.value ?? ""} placeholder={modal.kind === "permissions" ? "0755" : modal.kind === "folder" ? "Folder name" : modal.kind === "extract" ? "Destination folder (e.g. . or .. or public)" : "File name"} pattern={modal.kind === "permissions" ? "[0-7]{3,4}" : undefined} autoFocus required />
        {modal.kind === "permissions" && <p className="mt-2 text-xs text-slate-500">Use an octal mode such as 0644 for files or 0755 for folders.</p>}
        {modal.kind === "compress" && <p className="mt-2 text-xs text-slate-500">Supported formats: .zip, .7z, .rar</p>}
        {modal.kind === "extract" && <p className="mt-2 text-xs text-slate-500">Enter &quot;.&quot; for the current folder, &quot;..&quot; for the parent, or a folder path — it is created automatically if it doesn&apos;t exist.</p>}
      </>}
      <div className="mt-5 flex justify-end gap-2"><Button type="button" variant="outline" onClick={closeModal}>Cancel</Button><Button disabled={!!busy || (modal.kind === "edit" && modal.content === modal.originalContent)}>{busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}{modal.kind === "edit" ? "Save changes" : modal.kind === "rename" ? "Rename" : modal.kind === "permissions" ? "Apply" : modal.kind === "compress" ? "Compress" : modal.kind === "extract" ? "Extract" : "Create"}</Button></div>
    </form></div>, document.body)}
    
    {confirmAction && (
      <ConfirmDialog
        title={confirmAction.title}
        message={confirmAction.message}
        onConfirm={confirmAction.onConfirm}
        onCancel={() => setConfirmAction(null)}
      />
    )}
  </section>;
}

function MenuButton({ icon, label, onClick, danger = false }: { icon: React.ReactElement<{ className?: string }>; label: string; onClick: () => void; danger?: boolean }) {
  return <button type="button" onClick={onClick} className={`flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-slate-100 ${danger ? "text-red-600" : "text-slate-700"}`}>{icon && <span className="[&>svg]:h-4 [&>svg]:w-4">{icon}</span>}{label}</button>;
}
