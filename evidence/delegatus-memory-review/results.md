PR #5 review, head 4341ce9a9debf5397cfe8c7238d2c77ef8ed9410, base main 843037f49 (PR measured vs 5ac200ae4). 2026-12-15, Bun 1.4.4, macOS arm64.
sqlprobe.ts (50k x 4 KB rows, cache_size=-2048, mmap_size=0): new Database("") RSS +217.5..218.2 MiB; ":memory:" +217.7..217.9; named file +5.0 MiB. temp_store=1/2 on "": +218.1/+217.9.
catalog-bench-fair.ts 10k rows, 3 runs each, source rows released, 25 page-1 requests (snapshot + paginate limit 40):
 base : heap +5.20/5.28/5.28 MiB, RSS after publish +9.8/9.9/10.0, RSS after cursors +18.0/18.6/18.9, page-1 median 4.50/4.31/4.45 ms
 head : heap +0.23/0.23/0.23 MiB, RSS after publish +15.0/14.9/15.1, RSS after cursors +46.7/43.4/44.5, page-1 median 17.09/16.93/16.40 ms
Two module instances of caches.ts (?bundle=a / ?bundle=b): base sameMap=true; head sameMap=false, first instance's map cleared and detached.
