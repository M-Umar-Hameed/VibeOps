# Fix 836535b4: council sessions can be stopped or dismissed

Branch fix-council-stop. Added status "stopped", stopCouncil(id) (kills tracked agent process trees, guards in-flight rounds via a stopped check after each awaited runAgent and in a shared fail() helper), POST /council/:id/stop, UI Stop/Dismiss session menu item.
Resume of a stopped session returns the existing 409 (only failed is resumable).

Files: src/council/runs.ts, src/api/council-routes.ts, app/src/routes/create.tsx, app/src/routes/create-council.contextmenu.test.tsx, tests/council-stop.test.ts.
Tests: tests/council-*.test.ts 6 files / 51 passed (4 new in council-stop); app context-menu test 5 passed; root and app tsc clean.
