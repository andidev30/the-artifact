# Testing

| Suite | Tool | Where | Needs |
| --- | --- | --- | --- |
| Unit | Vitest | `apps/api/test/unit`, `apps/web/src/**/*.test.ts`, `packages/cli/test` | nothing |
| Integration | Vitest + Hono `app.request()` | `apps/api/test/integration` | Postgres, MinIO |
| End-to-end | Playwright | `e2e/` | Postgres, MinIO, Mailpit, Google Chrome |

Start the services first with `pnpm services` (Postgres on 5432, MinIO on 9000/9001, Mailpit on 1025/8025), and create the test database once:

```sh
docker compose exec postgres createdb -U artifact artifact_test
```

Tests never read `apps/api/.env`. They set their own environment and only use the `artifact_test` database (override with `TEST_DATABASE_URL`, which must still contain `artifact_test`), plus `artifact_test_selfhosted` for the self-hosted e2e server (see below). Migrations from `apps/api/drizzle` run automatically before the integration and e2e suites. Page content goes to the `artifact-test` bucket on that MinIO, created on first use (override the endpoint and keys with `TEST_S3_ENDPOINT`, `TEST_S3_ACCESS_KEY_ID`, `TEST_S3_SECRET_ACCESS_KEY`).

## Run

```sh
pnpm test                                        # unit + integration, every package
pnpm test:e2e                                    # Playwright
pnpm --filter @the-artifact/api test:unit        # API unit tests only, no database
pnpm --filter @the-artifact/api test:integration
pnpm --filter @the-artifact/web test
pnpm --filter @the-artifact/cli test             # CLI unit tests; its runs against the API are in the API's integration tests
pnpm lint                                        # includes a type check of the API tests
```

## Integration tests

They call the Hono app in-process, so no server runs. Every table in the `public` schema is truncated before each test, and files run one at a time because they share the database. Email is mocked (`vi.mock` of `src/mail.ts`), so Mailpit isn't needed; tests assert on the mocked `sendSignInLink` and `sendShareNotice` calls. Helpers in `test/integration/helpers.ts` create signed-in users, organizations, pages and complete MCP OAuth connections. `vitest.config.ts` pins `SELF_HOSTED` and the SMTP settings to their hosted defaults so a local `.env` can't leak in; tests that need other values change the `env` object and restore it afterwards (see `admin.test.ts`, and `no-email.test.ts`, which empties `env.smtp.host`).

`cli.test.ts` is the exception that listens on a port: it serves the app on a free port of `127.0.0.1` and runs the CLI from `packages/cli/src` as a child process against it (Node runs the TypeScript sources directly, so nothing is built first). It plays the browser for `login` by approving the consent request through the API.

Thumbnails are off in tests (`CHROME_PATH` is empty). `thumbnails.test.ts` turns them on with the installed Google Chrome (override with `TEST_CHROME_PATH`) to check rendering, serving and network isolation; without Chrome those tests are skipped.

### AI

`ai-settings.test.ts` and the AI tests after it talk to `test/integration/fake-llm.ts`, a local stand-in for an OpenAI-compatible server that answers `/v1/chat/completions` with scripted tool calls or text, streamed or not, and records every request. It listens on `127.0.0.1`, which tests let through by setting `env.ai.allowedHosts`. No real model runs in CI: answers would change from run to run, and models need a GPU and gigabytes of downloads.

The e2e run starts the same stand-in on `127.0.0.1:3009` (`e2e/fake-llm-server.ts`, port in `e2e/ports.ts`) and allows it on both APIs with `AI_ALLOWED_HOSTS`. Each turn it writes a page whose heading is the last message, names the page after it and answers "I wrote the page.", so `e2e/ai-editor.spec.ts` can check the editor end to end.

To try a real model locally, run [Ollama](https://ollama.com) on the Mac itself (in Docker on a Mac it gets no GPU) with a model that calls tools:

```sh
ollama pull qwen2.5-coder:7b
```

Add `AI_ALLOWED_HOSTS=localhost:11434` to `apps/api/.env`, restart `pnpm dev`, and enter `http://localhost:11434/v1` as the **Server address** and `qwen2.5-coder:7b` as the **Model** under **Account settings** → **AI**, with no API key. **Test** should say the model can change pages.

## End-to-end tests

`playwright.config.ts` starts two server pairs on dedicated ports, so a dev setup on 3000/5173 can keep running:

| Project | Runs as | API | Web | Database | Bucket |
| --- | --- | --- | --- | --- | --- |
| `chrome` (every spec outside `e2e/self-hosted/`) | the hosted service, `SELF_HOSTED=false` | `3004` | `5177` | `artifact_test` | `artifact-test` |
| `self-hosted-first-account`, then `self-hosted` (`e2e/self-hosted/`) | a self-hosted install, `SELF_HOSTED=true` | `3005` | `5178` | `artifact_test_selfhosted` | `artifact-test-selfhosted` |

Both APIs send email to Mailpit on `localhost:1025` and set `APP_URL` to their web app, which proxies to them through `API_URL`. The ports must be free; existing servers are not reused. Sign-in links and share emails are read from Mailpit's API (`MAILPIT_URL`, default `http://localhost:8025`). Each test uses unique email addresses and doesn't clean up, so tests can run in parallel and repeat.

The hosted database is never emptied, so its first account is long taken; specs that need an instance admin grant it with `grantInstanceAdmin` from `apps/api/test/e2e-db.ts`. The self-hosted database is created if missing, migrated and emptied by the global setup on every run, so `e2e/self-hosted/first-account.spec.ts` signs up the install's real first account. It is a project of its own that the other self-hosted specs depend on, so it runs alone before any other account exists there, and it gets no retry because a retry would no longer be first. Later specs reproduce account states the server no longer creates on its own (an account from before new accounts started onboarded) with `createSelfHostedAccount`. Override the self-hosted database with `TEST_SELF_HOSTED_DATABASE_URL` (it must contain `artifact_test` and differ from `TEST_DATABASE_URL`) and the bucket with `TEST_SELF_HOSTED_S3_BUCKET` (default: the hosted bucket's name plus `-selfhosted`). The bucket is separate because the storage sweep deletes every blob its own database doesn't refer to.

Playwright uses the installed Google Chrome (`channel: 'chrome'`). Without Chrome, run `npx playwright install chromium` and set `PW_CHROMIUM=1`.

### Accessibility

`e2e/accessibility.spec.ts` runs axe (`expectAccessible` from `e2e/axe.ts`) with the WCAG 2.1 A and AA rules on every main screen, once with the light and once with the dark colour-scheme preference; any violation fails the test. Published pages inside the viewer's frame are left out, because their content isn't ours. `e2e/keyboard.spec.ts` drives the main flows with the keyboard alone. A new screen, dialog or menu needs an `expectAccessible` call in one of the specs, and a new flow a keyboard test when it adds focus handling of its own.

On failure, traces are kept in `test-results/`; open one with `npx playwright show-trace <file>`.

## Load tests

k6 scripts for opening pages, publishing through MCP, the gallery and the thumbnail queue are in `load/`, with a Compose file for a production-like server and a seeding script. They aren't part of `pnpm test`; see `load/README.md`.
