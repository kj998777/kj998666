import { requireApiRole } from "@/lib/auth/requireRole";
import { createClient } from "@/lib/supabase/server";
import { getExamPdfMeta } from "@/lib/ai/pdf";
import { createAdminClient } from "@/lib/supabase/admin";
import { pageResponse } from "@/lib/bank/singlePage";
import { downloadPdf, examPage, pdfSource } from "@/lib/bank/pageCache";

// "디지털 시험지 PDF" 를 브라우저에서 만들 때(그림을 원본 쪽에서 오려 내야 함) 원본 시험지
// PDF의 원본 바이트가 필요해서 추가한 라우트. buildDigitizedPdf.ts 가 pdf.js로 이 바이트를
// 직접 읽어 쪽을 그림으로 렌더링한다. 시험지 원본 자체를 그대로 내려주므로(정답·해설 쪽이 남아
// 있을 수 있음) 디지털화 기능과 같은 admin 전용으로 막는다(DigitizeControl도 admin에게만 보임).
// 2026-09-30: 문항 은행 시험지 만들기(문항을 원본에서 오려 붙임)는 편집자도 쓰므로, 지금 원본(scan 없음)은 편집자 이상으로 연다.
// 편집자는 원래 정답표·해설을 고칠 수 있는 직원이라 뒤쪽 답지가 보여도 새는 것이 아니다. 스캔본(?scan=1)은 그대로 관리자만.
//
// 2026-11-29 Supabase 사용량 한도 초과(Cached Egress, 11/26 하루 13.5GB)로 서비스가 막힌 뒤 고침:
//  - ETag(파일 버전) + "private, no-cache": 브라우저가 받은 PDF를 보관했다가 다음에는 "바뀌었나?"만 묻는다.
//    안 바뀌었으면 304(빈 응답)로 답하고 Storage에서 아무것도 받지 않는다.
//  - ?page=N 은 스캔본(?scan=1)에도 된다 — 쪽 하나만 잘라 둔 것(lib/bank/pageCache.ts)을 준다.
//    오리기·디지털화 화면은 lib/pdf/clientPdf.ts 로 필요한 쪽만 받는다.
export async function GET(request: Request, { params }: { params: { code: string } }) {
  const url = new URL(request.url);
  const wantScan = url.searchParams.get("scan") === "1";
  const auth = await requireApiRole(wantScan ? "admin" : "editor");
  if (auth.error) return auth.error;

  const code = decodeURIComponent(params.code);
  const supabase = await createClient();
  const { data: exam } = (await supabase.from("exams").select("id").eq("code", code).single()) as any;
  if (!exam) return Response.json({ ok: false, msg: "시험을 찾을 수 없습니다." }, { status: 404 });

  const admin = createAdminClient(); // 역할은 위에서 확인 — 잘라 둔 쪽 저장·보관 스캔본 목록은 서비스롤로
  const src = await pdfSource(admin, exam.id, wantScan).catch(() => null);
  if (!src) {
    if (!wantScan) return Response.json({ ok: false, msg: "시험지 PDF가 저장되어 있지 않습니다." }, { status: 400 });
    const meta = await getExamPdfMeta(supabase, exam.id).catch(() => null);
    const msg = meta?.replaced_with_digitized
      ? "이 시험은 예전에 '원본으로 적용'하면서 스캔본이 지워졌습니다. 디지털화 칸의 '스캔본 다시 올리기'로 처음 올렸던 스캔 PDF를 넣어 주세요(디지털화는 다시 안 해도 됩니다)."
      : "시험지 PDF를 불러오지 못했습니다.";
    return Response.json({ ok: false, msg }, { status: meta?.replaced_with_digitized ? 409 : 400 });
  }

  const pageParam = url.searchParams.get("page");
  const pageNo = pageParam ? Math.floor(Number(pageParam)) : 0;
  const etag = `"${wantScan ? "s" : "o"}${src.tag}${pageNo ? "-p" + pageNo : ""}"`;
  const cache = { ETag: etag, "Cache-Control": "private, no-cache" };
  const inm = (request.headers.get("if-none-match") || "").split(",").map((x) => x.trim().replace(/^W\//, ""));
  if (inm.includes(etag)) return new Response(null, { status: 304, headers: cache });

  // ?page=N: 그 쪽 하나만(검토 문항 화면·문항 은행 미리 보기·오리기가 시험지 전체를 받지 않게)
  if (pageParam) {
    let one: { bytes: Uint8Array; total: number } | null = null;
    try {
      one = await examPage(admin, exam.id, pageNo, wantScan);
    } catch (e: any) {
      return Response.json({ ok: false, msg: e?.message || "시험지 PDF를 불러오지 못했습니다." }, { status: 400 });
    }
    if (!one) return Response.json({ ok: false, msg: "그 쪽이 없습니다." }, { status: 404 });
    return pageResponse(one, cache);
  }

  let bytes: Buffer;
  try {
    bytes = await downloadPdf(admin, src.path);
  } catch (e: any) {
    return Response.json({ ok: false, msg: e?.message || "시험지 PDF를 불러오지 못했습니다." }, { status: 400 });
  }
  return new Response(bytes as any, { headers: { "Content-Type": "application/pdf", ...cache } });
}
