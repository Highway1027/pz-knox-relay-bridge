# Knox Relay Bridge testing

No open tests here. What Tim must test about the Bridge is on the test page of Knox Mission Board (see `docs/test-page.json` in that repo), because the Bridge only shows its work together with the mod and the webapp. Checks for agents are in that repo's `docs/agent-tests.md`.

Automated checks: `npm test` (transport, telemetry, retry, protocol validators) and the packaged smoke test (`node scripts/smoke-packaged.mjs --real-pz`, see `AGENTS.md`).

## Results so far

- 27-12-2026: the format rules moved out of this file (they are in `testing-format.md` in Tim's `ai-setup` repo). There were no open sittings.
- 27-10-2026: file moved to the shared format. The old gates below passed or are
  outdated; their full steps are in git history (docs/TESTING.md before 27-10-2026).
- Phase 4 gate (test mission to PZ, restart, no repeats): passed on B42.20.4.
- Telemetry gate on B42.20.4 and Phase 5A schema check: passed, superseded by later Knox
  sittings.
- Experimental global audio probe (Bridge 0.2.8, Connector 0.20.0): no result recorded;
  see docs/PROTOCOL.md "Experimental global audio test" if it comes back.
