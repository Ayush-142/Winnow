# Migrating production from Nakalchi to Winnow

Run by hand on the VM, in this order. Nothing here has been run yet. Expect a
few minutes without the report UI and API.

CodeArena keeps working unchanged throughout: the new containers also answer to
`nakalchi-api` and `nakalchi-web`, and webhooks carry the signature under both
header names.

Commands assume the names in [deploy-runbook.md](deploy-runbook.md):
`codearena-mongo-1`, `codearena-redis-1`, `codearena-caddy-1`, the network
`codearena_codearena`, and the checkout in `~/Nakalchi`.

**Merge first.** The VM pulls `master`, so `fix/detection-and-service-bugs` must
be merged into `master` and pushed before step 4. Do it before step 1, so that
the UI and API aren't down while you wait for it.

**Pick a time when no contest is about to end.** CodeArena requests an analysis
once, when a contest is finalized, and gives up after three attempts. A contest
finalized while the API is down is never analysed.

## 1. Let the queue drain

The queue prefix changes, so the new worker will not see jobs left under the
old one.

```bash
cd ~/Nakalchi
docker compose -f docker-compose.prod.yml stop nakalchi-api    # no new jobs
for key in wait active paused; do
  docker exec codearena-redis-1 redis-cli LLEN "Nakalchi::analyze:$key"
done
docker exec codearena-redis-1 redis-cli ZCARD "Nakalchi::analyze:delayed"
```

The double colon is right: the prefix itself ends in one. Continue when all
four are `0`. (`Nakalchi::analyze:failed` may be non-zero; those jobs are
finished.)

Then list the analyses that are still unfinished in MongoDB:

```bash
docker exec codearena-mongo-1 mongosh "mongodb://nakalchi_svc:<pass>@localhost:27017/Nakalchi?authSource=Nakalchi" --quiet --eval \
  "db.analyses.find({ status: { \$in: ['queued', 'running'] } }, { status: 1, source: 1, 'contestRef.contestId': 1, createdAt: 1 }).sort({ createdAt: 1 }).forEach(a => print(a._id, a.status, a.source, a.contestRef?.contestId ?? '-', a.createdAt.toISOString()))"
```

It should print nothing. With the queue empty, anything it lists has lost its
job, for example because the old worker was killed too often. **The new worker
cannot recover these:** it looks for their jobs under the new queue prefix and
finds none, so they would stay `queued` or `running` forever. Note the ids and
contests, then end each one by hand:

```bash
docker exec codearena-mongo-1 mongosh "mongodb://nakalchi_svc:<pass>@localhost:27017/Nakalchi?authSource=Nakalchi" --quiet --eval \
  "db.analyses.updateOne({ _id: ObjectId('<id>'), status: { \$in: ['queued', 'running'] } }, { \$set: { status: 'failed', error: 'abandoned before the Winnow migration', completedAt: new Date() } })"
```

If the analysis has a callback URL, the new worker sends its failure webhook,
provided it is running within 24 hours. To get a result after
all, request a new analysis once step 6 is done.

## 2. Back up MongoDB

```bash
docker exec codearena-mongo-1 mongodump -u nakalchi_svc -p '<pass>' \
  --authenticationDatabase Nakalchi --db=Nakalchi --archive --gzip \
  > ~/backups/before-winnow-$(date +%Y%m%d-%H%M).gz
ls -l ~/backups/before-winnow-*.gz    # must not be empty
cp packages/service/.env.production ~/backups/service.env.before-winnow
cp packages/web/.env.production ~/backups/web.env.before-winnow
```

## 3. Stop and remove the old containers

Do this **before** updating the checkout, while the compose file still knows
the old service names. If old and new containers ran together, both would
answer to `nakalchi-api`, and Docker would split requests between them.

```bash
docker compose -f docker-compose.prod.yml down
docker ps -a --filter name=nakalchi          # must list nothing
```

`down` leaves the shared network alone, because it is external.

## 4. Update the code

The branch must be merged into `master` by now (see the top of this page);
otherwise `git pull` brings nothing new. The repository is already called
`Winnow` on GitHub, only this checkout still points to the old address.

```bash
git remote set-url origin https://github.com/Ayush-142/Winnow.git
git branch --show-current                    # must print master
git pull --ff-only
ls packages/service/src/queue/recovery.ts    # exists only if the merge is in
cd ~ && mv Nakalchi Winnow && cd Winnow      # keeps the .env.production files
```

Moving the directory changes the compose project name, so containers will be
called `winnow-winnow-api-1` and so on. That is only safe because step 3
removed the old ones.

## 5. Update the .env files

`packages/web/.env.production`: rename the variables, and add the login.
Without it the UI refuses every request.

| old | new |
|---|---|
| `NAKALCHI_API_BASE_URL=http://nakalchi-api:3000` | `WINNOW_API_BASE_URL=http://winnow-api:3000` |
| `NAKALCHI_API_KEY=…` | `WINNOW_API_KEY=…` (same value) |
| – | `WINNOW_WEB_USERNAME=…` |
| – | `WINNOW_WEB_PASSWORD=…` (`openssl rand -hex 24`) |

`packages/service/.env.production`: set `QUEUE_PREFIX=Winnow:`. Leave
`API_KEYS`, `WEBHOOK_SECRET` and the `CODEARENA_*` values alone. Then choose
one of these for `MONGO_URI`:

**A. Keep the old database name (simplest).** Leave `MONGO_URI` unchanged. The
name is internal and nobody sees it.

**B. Copy the data to a `Winnow` database.** Needs the MongoDB root login once.
The existing user keeps its name and gets access to the new database:

```bash
docker exec codearena-mongo-1 mongosh -u '<root-user>' -p '<root-pass>' --authenticationDatabase admin --eval \
  "db.getSiblingDB('Nakalchi').grantRolesToUser('nakalchi_svc', [{ role: 'readWrite', db: 'Winnow' }])"

cat ~/backups/before-winnow-<timestamp>.gz | docker exec -i codearena-mongo-1 mongorestore \
  -u nakalchi_svc -p '<pass>' --authenticationDatabase Nakalchi \
  --archive --gzip --nsFrom='Nakalchi.*' --nsTo='Winnow.*'
```

Then change only the database in the URI. `authSource` stays, because that is
where the user is defined:

```
MONGO_URI=mongodb://nakalchi_svc:<pass>@mongo:27017/Winnow?authSource=Nakalchi
```

Compare the counts before going on, and keep the old database until you are
sure:

```bash
docker exec codearena-mongo-1 mongosh "mongodb://nakalchi_svc:<pass>@localhost:27017/?authSource=Nakalchi" --quiet --eval \
  "for (const d of ['Nakalchi','Winnow']) for (const c of ['analyses','pairs','submission_snapshots']) print(d, c, db.getSiblingDB(d)[c].countDocuments())"
```

With B, also change `--db=Nakalchi` to `--db=Winnow` in the backup cron job
(`crontab -e`), but leave its `--authenticationDatabase Nakalchi`.

## 6. Start the new containers

```bash
docker compose -f docker-compose.prod.yml build
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml exec winnow-worker \
  node packages/service/dist/scripts/backfillMaxSim.js        # see deploy-runbook.md, 8b
```

Check that every name, old and new, leads to exactly one address:

```bash
for name in winnow-api winnow-web nakalchi-api nakalchi-web; do
  docker exec codearena-frontend-1 getent ahostsv4 $name | awk -v n=$name '{print n, $1}' | sort -u
done
docker compose -f docker-compose.prod.yml exec winnow-api wget -qO- http://localhost:3000/healthz
curl -s -o /dev/null -w '%{http_code}\n' https://nakalchi-ayush.duckdns.org/     # 401: the new login
```

Finally, let a small test contest finish and check that its integrity result
arrives in CodeArena. That covers the alias, the queue and the signature.

## 7. Register the new domain and update Caddy

Any time later; the old domain keeps working.

1. Register the new DuckDNS name, and add it to the `domains=` list in
   `~/duckdns/duck.sh` next to the old one. Run the script once and check
   `dig +short <new-domain>`.
2. In CodeArena's `Caddyfile`, serve both domains from the new names:
   ```caddyfile
   <new-domain>, nakalchi-ayush.duckdns.org {
   	handle /api/* {
   		reverse_proxy winnow-api:3000
   	}
   	handle {
   		reverse_proxy winnow-web:3000
   	}
   }
   ```
3. `docker exec codearena-caddy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile`
4. Replace `nakalchi-ayush.duckdns.org` in this repository's docs.

## 8. Changes CodeArena needs

None are urgent. Its own variable names and its `/internal/webhooks/nakalchi`
route can stay as they are.

| Change | Where in CodeArena |
|---|---|
| Verify `X-Winnow-Signature` instead of `X-Nakalchi-Signature` (same value, same secret) | `api/src/routes/internalWebhooks.ts` |
| `NAKALCHI_API_BASE_URL=http://winnow-api:3000` | `api/.env.production` and `worker/.env.production` |
| Upstreams `winnow-api` and `winnow-web` | `Caddyfile` (step 7) |
| `NEXT_PUBLIC_NAKALCHI_WEB_URL=https://<new-domain>`, then rebuild the frontend | root `.env.production` |

Two behaviour changes to know about: admins following a report link are asked
for the new login, and a contest is limited to 1,250 submissions per
problem and language, 10,000 in total (was 5,000 in total).

## 9. When the old names can be removed

| Old name | Defined in | Remove when |
|---|---|---|
| `X-Nakalchi-Signature` header | `packages/service/src/webhooks/notify.ts` | CodeArena verifying the new header is deployed, and a webhook has been accepted since |
| `nakalchi-api` alias | `docker-compose.prod.yml` | CodeArena's api and worker, and Caddy, use `winnow-api` |
| `nakalchi-web` alias | `docker-compose.prod.yml` | Caddy uses `winnow-web` |
| `nakalchi-ayush.duckdns.org` | DuckDNS, `Caddyfile` | CodeArena's frontend has been rebuilt with the new URL, and old links no longer matter |
| `Nakalchi` database (after 5B) | MongoDB | the new database has been in use, and backed up, for as long as you want to be able to go back |

## Going back

```bash
cd ~/Winnow && docker compose -f docker-compose.prod.yml down
git checkout b61f438                          # last commit before this work
cp ~/backups/service.env.before-winnow packages/service/.env.production
cp ~/backups/web.env.before-winnow packages/web/.env.production
docker compose -f docker-compose.prod.yml up -d --build
```

The old version ignores the fields added since, so the database needs no
restoring. With 5B, analyses made after the switch exist only in `Winnow`.
