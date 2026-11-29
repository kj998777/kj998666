import "server-only";
import { PDFDocument } from "pdf-lib";
import { getExamPdfMeta, listScanPaths } from "@/lib/ai/pdf";
import { hash32 } from "@/lib/similar/recommend";

// 2026-10-05 Supabase 사용량: 무료 한도(Cached Egress 5GB)를 넘었다(10/1~10/2에 하루 2~4GB). 과외 검토·맞춤 시험지·
// 입학테스트·오답 유사문제 화면이 문항 쪽 하나를 보여 줄 때마다 서버가 Storage에서 시험지 PDF 전체(스캔본은 수 MB)를
// 새로 받았기 때문이다. 이제는 시험지 하나(같은 버전)당 처음 한 번만 전체를 받아 모든 쪽을 한 쪽짜리 PDF로 잘라
// exam-pdfs 버킷의 _pages/<시험 id>/<버전>/ 아래에 저장해 두고, 그다음부터는 그 작은 파일만 받는다.
//  - 버전 = exam_pdf_meta.storage_path + uploaded_at (새로 올리거나 디지털 시험지를 원본으로 적용하면 바뀜 → 새로 자름)
//  - 파일 이름 "<쪽>_of_<전체 쪽 수>.pdf" — 목록 조회(전송량 거의 없음)로 전체 쪽 수도 함께 안다.
//  - 저장이 실패해도(권한·용량) 예전처럼 전체에서 잘라 돌려준다.

const BUCKET = "exam-pdfs";

// 2026-11-29 Cached Egress 한도 초과(11/26 하루 13.5GB — 재구성·디지털화 작업 중 원본·스캔본 전체를 계속 다시 받음)로
// 서비스가 막힌 뒤: 스캔본(?scan=1)도 쪽마다 잘라 두고, 버전 표(tag)를 ETag로 써서 브라우저가 같은 파일을 다시 받지 않게 한다.

/** 지금 원본(scan=false) 또는 디지털화용 스캔본(scan=true)의 저장 경로와 버전 표. 없으면 null. */
export async function pdfSource(admin: any, examId: string, scan = false): Promise<{ path: string; tag: string } | null> {
  const meta = await getExamPdfMeta(admin, examId).catch(() => null);
  if (!meta?.storage_path) return null;
  let path: string = meta.storage_path;
  if (scan && meta.replaced_with_digitized) path = (await listScanPaths(admin, examId))[0] ?? "";
  if (!path) return null;
  // 지금 원본은 예전과 같은 식(storage_path|uploaded_at) — 이미 잘라 둔 _pages/ 폴더를 그대로 쓴다.
  // 따로 보관한 스캔본은 파일 이름에 시각이 들어 있어 경로만으로 버전이 갈린다.
  const tag = hash32(path + "|" + (path === meta.storage_path ? String(meta.uploaded_at ?? "") : "")).toString(36);
  return { path, tag };
}

/** 원본 바이트(한 번 받기) */
export async function downloadPdf(admin: any, path: string): Promise<Buffer> {
  const { data, error } = await admin.storage.from(BUCKET).download(path);
  if (error || !data) throw new Error("저장된 시험지 PDF를 불러오지 못했습니다: " + (error?.message || "?"));
  return Buffer.from(await data.arrayBuffer());
}

async function splitAll(src: Uint8Array | Buffer): Promise<Uint8Array[]> {
  const doc = await PDFDocument.load(src, { ignoreEncryption: true });
  const out: Uint8Array[] = [];
  for (let i = 0; i < doc.getPageCount(); i++) {
    const one = await PDFDocument.create();
    const [pg] = await one.copyPages(doc, [i]);
    one.addPage(pg);
    out.push(await one.save());
  }
  return out;
}

/** 시험지 n쪽(1부터)만 담은 PDF와 전체 쪽 수. 없는 쪽이면 null. 시험지가 없으면 예외. scan=true면 디지털화용 스캔본 기준. */
export async function examPage(admin: any, examId: string, n: number, scan = false): Promise<{ bytes: Uint8Array; total: number } | null> {
  const want = Math.floor(Number(n));
  if (!Number.isFinite(want) || want < 1) return null;
  const src = await pdfSource(admin, examId, scan);
  if (!src) throw new Error(scan ? "스캔본 PDF가 없습니다." : "시험지 PDF가 저장되어 있지 않습니다.");
  const dir = `_pages/${examId}/${src.tag}`;

  // 1) 잘라 둔 쪽이 있으면 그것만
  try {
    const { data: files } = await admin.storage.from(BUCKET).list(dir, { limit: 1000 });
    const names: string[] = ((files as any[]) ?? []).map((f) => String(f.name));
    const m = names.map((x) => /^(\d+)_of_(\d+)\.pdf$/.exec(x)).find((r) => r && Number(r[1]) === want);
    const anyName = names.map((x) => /^(\d+)_of_(\d+)\.pdf$/.exec(x)).find(Boolean);
    if (anyName && want > Number(anyName[2])) return null;
    if (m) {
      const { data, error } = await admin.storage.from(BUCKET).download(`${dir}/${m[0]}`);
      if (!error && data) return { bytes: new Uint8Array(await data.arrayBuffer()), total: Number(m[2]) };
    }
  } catch {
    /* 목록·다운로드 실패 → 아래에서 전체로 */
  }

  // 2) 처음이면 전체를 한 번 받아 모든 쪽을 잘라 저장
  const pages = await splitAll(await downloadPdf(admin, src.path));
  const total = pages.length;
  await Promise.all(
    pages.map((bytes, i) =>
      admin.storage
        .from(BUCKET)
        .upload(`${dir}/${i + 1}_of_${total}.pdf`, Buffer.from(bytes), { contentType: "application/pdf", upsert: true })
        .catch(() => null)
    )
  );
  if (want > total) return null;
  return { bytes: pages[want - 1], total };
}

/** 문항 하나가 인쇄된 쪽(source_page)만 — 맞춤 시험지·입학테스트용(lib/bank/singlePage.ts singlePagePdf와 같은 결과) */
export async function itemPage(admin: any, itemId: string): Promise<Uint8Array | null> {
  const { data: ie } = await admin.from("item_explanations").select("exam_id, source_page").eq("id", itemId).maybeSingle();
  if (!ie?.source_page) return null;
  try {
    return (await examPage(admin, ie.exam_id, Number(ie.source_page)))?.bytes ?? null;
  } catch {
    return null;
  }
}
