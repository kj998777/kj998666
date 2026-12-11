"use client";

import { useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { listShrinkCandidates, pointToShrunk, type ShrinkCandidate } from "./actions";

// 2026-11-29 큰 스캔본 줄이기(운영 현황) — Supabase Cached Egress 한도 초과 뒤 추가. 자세한 이유는 actions.ts 아래쪽 주석.
// 이 브라우저에서 쪽마다 200dpi JPEG로 다시 그려(쪽 크기·쪽 수는 그대로) 새 파일로 올린다. 예전 파일은 남겨 둔다.

const DPI = 200;
const MAX_PX = 2600; // 긴 변 최대(A4 200dpi ≈ 2339)
const JPEG_Q = 0.8;

type Row = ShrinkCandidate & { status?: string; after?: number };

async function shrinkPdf(src: Uint8Array, onPage: (i: number, n: number) => void): Promise<{ bytes: Uint8Array; pages: number }> {
  const { loadPdfJs } = await import("@/app/(staff)/exams/[code]/buildDigitizedPdf");
  const pdfjs = await loadPdfJs();
  const { PDFDocument } = await import("pdf-lib");
  const doc = await pdfjs.getDocument({ data: src }).promise;
  const out = await PDFDocument.create();
  const n = doc.numPages;
  for (let i = 1; i <= n; i++) {
    onPage(i, n);
    const pg = await doc.getPage(i);
    const v1 = pg.getViewport({ scale: 1 }); // 회전·잘라낸 영역까지 반영된 쪽 크기(문항 좌표의 기준)
    const scale = Math.min(DPI / 72, MAX_PX / Math.max(v1.width, v1.height));
    const vp = pg.getViewport({ scale });
    const cv = document.createElement("canvas");
    cv.width = Math.ceil(vp.width);
    cv.height = Math.ceil(vp.height);
    const ctx = cv.getContext("2d") as CanvasRenderingContext2D;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, cv.width, cv.height);
    await pg.render({ canvasContext: ctx, viewport: vp }).promise;
    const blob: Blob = await new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error("쪽을 그림으로 바꾸지 못했습니다."))), "image/jpeg", JPEG_Q));
    const jpg = await out.embedJpg(new Uint8Array(await blob.arrayBuffer()));
    const page = out.addPage([v1.width, v1.height]);
    page.drawImage(jpg, { x: 0, y: 0, width: v1.width, height: v1.height });
    pg.cleanup();
    cv.width = cv.height = 0;
  }
  await doc.destroy();
  return { bytes: await out.save(), pages: n };
}

const mb = (b?: number) => (b == null ? "" : `${(b / 1048576).toFixed(1)}MB`);

export default function ShrinkScans() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  async function load() {
    setBusy(true);
    setMsg("");
    const r = await listShrinkCandidates();
    setBusy(false);
    if (!r.ok) return setMsg(r.msg || "목록을 읽지 못했습니다.");
    setRows(r.items ?? []);
    if (!r.items?.length) setMsg("8MB가 넘는 스캔본이 없습니다.");
  }

  function patch(i: number, p: Partial<Row>) {
    setRows((rs) => (rs ? rs.map((x, j) => (j === i ? { ...x, ...p } : x)) : rs));
  }

  async function runAll() {
    if (!rows) return;
    setBusy(true);
    const supabase = createClient();
    let saved = 0;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.after) continue;
      try {
        patch(i, { status: "받는 중…" });
        const url = `/exams/${encodeURIComponent(r.code)}/original-pdf${r.kind === "scan" ? "?scan=1" : ""}`;
        const res = await fetch(url, { credentials: "same-origin" });
        if (!res.ok) throw new Error(`원본을 받지 못했습니다 (${res.status}).`);
        const src = new Uint8Array(await res.arrayBuffer());
        const srcSize = src.byteLength; // pdf.js가 넘겨받은 버퍼를 비우므로 크기는 먼저 적어 두고, 아래에는 복사본을 넘긴다
        const { loadPdfJs } = await import("@/app/(staff)/exams/[code]/buildDigitizedPdf");
        const before = (await (await loadPdfJs()).getDocument({ data: src.slice() }).promise).numPages;
        const out = await shrinkPdf(src.slice(), (k, n) => patch(i, { status: `줄이는 중… ${k}/${n}쪽` }));
        if (out.pages !== before) throw new Error("쪽 수가 달라져서 멈췄습니다.");
        if (out.bytes.byteLength > srcSize * 0.8) {
          patch(i, { status: `이미 충분히 작음(${mb(out.bytes.byteLength)}) — 그대로 둠` });
          continue;
        }
        patch(i, { status: "올리는 중…" });
        const path = r.kind === "scan" ? `${r.examId}/scan-${Date.now()}.pdf` : `${r.examId}/${Date.now()}.pdf`;
        const { error } = await supabase.storage.from("exam-pdfs").upload(path, new Blob([out.bytes as BlobPart], { type: "application/pdf" }), {
          contentType: "application/pdf",
          upsert: false,
        });
        if (error) throw new Error("올리지 못했습니다: " + error.message);
        if (r.kind === "current") {
          const p = await pointToShrunk(r.examId, path);
          if (!p.ok) throw new Error(p.msg || "원본을 바꾸지 못했습니다.");
        }
        saved += r.bytes - out.bytes.byteLength;
        patch(i, { status: "완료", after: out.bytes.byteLength });
      } catch (e: any) {
        patch(i, { status: "실패: " + (e?.message || String(e)) });
      }
    }
    setBusy(false);
    setMsg(saved ? `모두 ${mb(saved)} 줄였습니다.` : "줄인 파일이 없습니다.");
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-secondary" disabled={busy} onClick={load}>
          {busy && !rows ? "찾는 중…" : "큰 스캔본 찾기"}
        </button>
        {rows && rows.length > 0 && (
          <button type="button" className="btn-primary" disabled={busy} onClick={runAll}>
            {busy ? "줄이는 중…(창을 닫지 마세요)" : `${rows.filter((r) => !r.after).length}개 줄이기`}
          </button>
        )}
      </div>
      {rows && rows.length > 0 && (
        <ul className="text-sm divide-y divide-slate-100">
          {rows.map((r) => (
            <li key={r.path} className="py-1.5 flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 truncate">
                {r.name} <span className="text-xs text-slate-400">· {r.kind === "scan" ? "보관 스캔본" : "지금 원본"}</span>
              </span>
              <span className="text-xs tabular-nums text-slate-500">
                {mb(r.bytes)}
                {r.after ? ` → ${mb(r.after)}` : ""} {r.status ? `· ${r.status}` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
      {msg && <p className="text-xs text-slate-600">{msg}</p>}
    </div>
  );
}
