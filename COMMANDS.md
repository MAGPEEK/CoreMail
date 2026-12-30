# CoreMail — Command Reference

Everyday commands for a CoreMail server, checked against 12.8.6 with the Compose file from
[docs/deploy.md](docs/deploy.md). Run them in the directory of `docker-compose.yml`.

- Users, mailboxes, domains, certificates, protocols: [admin CLI](#admin-cli)
- Queue, message trace, audit log: [REST API](#rest-api)
- [Containers and services](#containers-and-services) · [Logs](#logs) · [Mail tests](#mail-tests) · [Database](#database) · [Redis](#redis) · [Backup and restore](#backup-and-restore) · [Update](#update)

## Containers and services

```bash
docker compose ps                                  # containers and their health
docker stats --no-stream                           # CPU, memory, network
curl -s http://localhost:3000/healthz              # {"ok":true,…,"version":"…"}

docker exec coremail supervisorctl status          # all services inside the container
docker exec coremail supervisorctl restart protocols:smtp-server
docker exec coremail supervisorctl restart gateway:api-gateway
docker compose restart coremail                    # everything
```

Service names carry their group, as `status` prints them:

| Group | Services |
|-------|----------|
| `infrastructure:` | `auth-service`, `security-filter` |
| `gateway:` | `api-gateway`, `autodiscover` |
| `protocols:` | `smtp-server`, `imap-server`, `pop3-server`, `caldav-server` |
| `optional:` | `activesync`, `backup-service` |
| none | `jmap-server`, `mapi-server` |

## Admin CLI

The CLI is part of the image. Every command and option: [docs/cli.md](docs/cli.md).

```bash
docker exec -it coremail coremail login -u admin@example.com     # once; asks for the password and the 2FA code
docker exec -it coremail coremail --help

docker exec -it coremail coremail user list
docker exec -it coremail coremail user create john@example.com --name "John Doe" --quota 5GB
docker exec -it coremail coremail user set-password john@example.com
docker exec -it coremail coremail user delete john@example.com
docker exec -it coremail coremail mailbox quota john@example.com 10GB
docker exec -it coremail coremail mailbox recalculate            # storage usage of all mailboxes
docker exec -it coremail coremail domain list
docker exec -it coremail coremail connector status               # ports and TLS
docker exec -it coremail coremail cert list
```

## REST API

For what the CLI does not cover. `jq` is needed on the host. This login works for an account
without two-factor authentication; with it, use the admin panel or the
[MCP interface](docs/mcp.md).

```bash
API=http://localhost:3000
read -rp 'Admin address: ' EMAIL; read -rsp 'Password: ' PASS; echo
TOKEN=$(jq -n --arg e "$EMAIL" --arg p "$PASS" '{email:$e,password:$p}' \
  | curl -s "$API/auth/login" -H 'Content-Type: application/json' -d @- | jq -r .accessToken)
AUTH="Authorization: Bearer $TOKEN"
```

**Outbound queue**

```bash
curl -s -H "$AUTH" "$API/api/v1/admin/queues/stats" | jq                       # numbers per state
curl -s -H "$AUTH" "$API/api/v1/admin/queues/jobs?state=failed&limit=20" | jq '.jobs'
curl -s -H "$AUTH" -X POST "$API/api/v1/admin/queues/jobs/<id>/retry"          # try one message again
curl -s -H "$AUTH" -X POST "$API/api/v1/admin/queues/retry-failed"             # try all failed messages again
curl -s -H "$AUTH" -X DELETE "$API/api/v1/admin/queues/jobs/<id>"              # discard one message
```

**Message trace** — filters `sender`, `recipient`, `subject` (part of the text), `status`
(`ACCEPTED`, `DELIVERED`, `JUNK`, `QUARANTINE`, `REJECTED`, `DEFERRED`), `from` and `to` (ISO 8601)

```bash
curl -s -H "$AUTH" "$API/api/v1/admin/message-trace?recipient=john@example.com&status=REJECTED" \
  | jq '.items[] | {timestamp, message}'
curl -s -H "$AUTH" "$API/api/v1/admin/message-trace/export?sender=john@example.com" -o message-trace.csv
```

**Audit log**

```bash
curl -s -H "$AUTH" "$API/api/v1/admin/audit-log?limit=20" \
  | jq '.entries[] | {timestamp, actorEmail, action, targetName, success}'
```

## Logs

```bash
docker logs -f coremail                                   # all services, live
docker logs --since 1h coremail 2>&1 | grep '"level":50'  # errors of the last hour
docker logs -f coremail 2>&1 | grep '"service":"smtp'     # one service
```

## Mail tests

```bash
docker exec coremail sh -c 'for p in 25 465 587 143 993; do nc -z localhost $p && echo "$p open" || echo "$p CLOSED"; done'
docker exec -it coremail openssl s_client -connect localhost:587 -starttls smtp
```

## Database

Read only; change data through the CLI or the admin panel. Column names are camelCase and need
double quotes.

```bash
docker exec -it coremail-postgres psql -U coremail -d coremail      # shell

docker exec coremail-postgres psql -U coremail -d coremail -c \
  'SELECT email, role, "usedBytes"/1048576 AS used_mb, "quotaBytes"/1048576 AS quota_mb FROM users ORDER BY "usedBytes" DESC;'

docker exec coremail-postgres psql -U coremail -d coremail -c \
  'SELECT name, "primary", active, "createdAt" FROM domains;'
```

## Redis

```bash
docker exec -it coremail-redis sh -c 'redis-cli -a "$(cat /run/coremail/redis-password)" --no-auth-warning'

docker exec coremail-redis sh -c 'redis-cli -a "$(cat /run/coremail/redis-password)" --no-auth-warning LLEN bull:smtp-outbound:wait'
docker exec coremail-redis sh -c 'redis-cli -a "$(cat /run/coremail/redis-password)" --no-auth-warning INFO memory' | grep used_memory_human
```

With `REDIS_PASSWORD` set in `.env`, use that value.

## Backup and restore

What to back up: [docs/deploy.md → Backup](docs/deploy.md#backup). The built-in encrypted backups
with schedules and restore are in the admin panel: [docs/backup.md](docs/backup.md).

```bash
docker exec coremail-postgres pg_dump -U coremail -Fc coremail > coremail-$(date +%F).dump
```

Restore — PostgreSQL keeps running, only CoreMail stops. This overwrites the current database:

```bash
docker compose stop coremail
docker exec -i coremail-postgres pg_restore -U coremail -d coremail --clean --if-exists < coremail-<date>.dump
docker compose up -d
```

## Update

The Compose file names the version it installs. Steps: [docs/deploy.md → Update](docs/deploy.md#update).
