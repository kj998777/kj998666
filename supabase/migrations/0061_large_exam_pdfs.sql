-- 2026-11-29 Supabase Cached Egress 한도 초과 뒤: 운영 현황(/admin/ops)의 "큰 스캔본 줄이기"가 exam-pdfs 버킷의 큰 파일을 찾을 때 쓴다.
-- storage 스키마는 API로 열려 있지 않아 이름·크기만 돌려주는 함수를 둔다. 서비스롤(서버)만 부를 수 있다.
create or replace function public.large_exam_pdfs(min_bytes bigint)
returns table (name text, bytes bigint)
language sql
security definer
set search_path = ''
as $$
  select o.name, (o.metadata->>'size')::bigint
  from storage.objects o
  where o.bucket_id = 'exam-pdfs'
    and o.name not like '\_pages/%'
    and o.name not like '\_solutions/%'
    and (o.metadata->>'size')::bigint >= min_bytes
  order by 2 desc;
$$;

revoke all on function public.large_exam_pdfs(bigint) from public, anon, authenticated;
grant execute on function public.large_exam_pdfs(bigint) to service_role;
