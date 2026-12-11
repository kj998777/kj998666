// 브라우저 쪽 시험지 PDF 받기 — 2026-11-29 Supabase 사용량 한도 초과(Cached Egress, 11/26 하루 13.5GB) 뒤 추가.
// 원인: 문항 오리기·디지털 시험지·그림 고치기가 만들 때마다 시험지 전체(스캔본은 최대 40MB)를 "cache: no-store"로 새로 받았다.
//  1) 같은 주소는 이 탭에서 한 번만 받는다(메모리 캐시, 너무 커지면 오래된 것부터 버림).
//  2) 서버(/exams/[code]/original-pdf)가 ETag를 주므로 새로고침 뒤에도 브라우저가 보관본을 쓰고, 바뀌었는지만 묻는다(304).
//  3) pagedPdfDoc: 오리기·그림 그리기에는 시험지 전체가 아니라 그 쪽 하나(?page=N)만 받는다.
// pdf.js에 넘기는 바이트는 매번 복사본이다(pdf.js가 넘겨받은 버퍼를 워커로 옮겨 비워 버릴 수 있음).

const MAX_BYTES = 300 * 1024 * 1024;
const cache = new Map<string, Promise<Uint8Array>>();
const sizes = new Map<string, number>();

function trim() {
  let total = 0;
  for (const v of sizes.values()) total += v;
  for (const k of cache.keys()) {
    if (total <= MAX_BYTES) break;
    total -= sizes.get(k) ?? 0;
    cache.delete(k);
    sizes.delete(k);
  }
}

async function load(url: string): Promise<Uint8Array> {
  const r = await fetch(url, { credentials: "same-origin" });
  if (!r.ok) {
    let m = `PDF를 불러오지 못했습니다 (${r.status}).`;
    try {
      const j = await r.json();
      if (j?.msg) m = j.msg;
    } catch {
      /* 무시 */
    }
    throw new Error(m);
  }
  return new Uint8Array(await r.arrayBuffer());
}

/** PDF 바이트(복사본). 같은 주소는 한 번만 받는다. 실패하면 캐시에 남기지 않는다. */
export async function fetchPdfBytes(url: string): Promise<Uint8Array> {
  let p = cache.get(url);
  if (!p) {
    p = load(url);
    cache.set(url, p);
    p.then(
      (b) => {
        sizes.set(url, b.byteLength);
        trim();
      },
      () => {
        cache.delete(url);
        sizes.delete(url);
      }
    );
  } else {
    // 최근에 쓴 것을 뒤로(오래된 것부터 버리도록)
    cache.delete(url);
    cache.set(url, p);
  }
  return (await p).slice();
}

/** 다시 올리거나 고친 뒤 최신본을 받아야 할 때 */
export function forgetPdf(prefix: string) {
  for (const k of [...cache.keys()]) {
    if (k.startsWith(prefix)) {
      cache.delete(k);
      sizes.delete(k);
    }
  }
}

export function withPage(url: string, n: number): string {
  return url + (url.includes("?") ? "&" : "?") + "page=" + n;
}

/**
 * pdf.js 문서처럼 getPage(n)만 쓰는 곳(오리기·그림 그리기)에 넘기는 "쪽별로 받는 문서".
 * /exams/[code]/original-pdf 의 ?page=N(쪽 하나만 잘라 둔 것)을 받고, 그게 안 되면 예전처럼 전체를 한 번 받는다.
 */
export function pagedPdfDoc(lib: any, url: string) {
  const docs = new Map<number, Promise<any>>();
  let whole: Promise<any> | null = null;
  const full = () => (whole ??= fetchPdfBytes(url).then((b) => lib.getDocument({ data: b }).promise));
  return {
    async getPage(n: number) {
      if (!docs.has(n))
        docs.set(
          n,
          fetchPdfBytes(withPage(url, n)).then((b) => lib.getDocument({ data: b }).promise)
        );
      try {
        return await (await docs.get(n)!).getPage(1);
      } catch {
        docs.delete(n);
        return (await full()).getPage(n);
      }
    },
    async destroy() {
      const all = [...docs.values(), ...(whole ? [whole] : [])];
      docs.clear();
      whole = null;
      for (const d of all) {
        try {
          (await d).destroy();
        } catch {
          /* 무시 */
        }
      }
    },
  };
}

/** 전체 문서(쪽 단위로 못 쓰는 주소용) — 바이트는 캐시를 거친다 */
export async function wholePdfDoc(lib: any, url: string) {
  return lib.getDocument({ data: await fetchPdfBytes(url) }).promise;
}
