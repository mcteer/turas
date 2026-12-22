#!/bin/sh
# One fresh, network-disabled pgvector:0.8.7-pg18 container only. Feed to
# docker exec -i ID sh -s -- a|b FIRST_32_HEX. Never retry a partial bootstrap.
set -eu
umask 077

fail() {
    printf '%s\n' 'Turas bootstrap refused; retire this disposable container.' >&2
    exit 1
}

[ "$(id -u)" = 0 ] && [ ! -t 0 ] || fail
# BASE has exactly two arguments. Only the separate DATA supervisor supplies
# the third; no role or database identifier is accepted from the caller.
if [ "$#" -eq 2 ]; then
    case "$1" in a|b) ;; *) fail ;; esac
    roles='migrator worker reader'
    inherit=INHERIT
elif [ "$#" -eq 3 ] && [ "$3" = DATA-v1 ]; then
    case "$1" in rollback|a|b) ;; *) fail ;; esac
    roles='migrator fixture service consumer verifier cleanup'
    inherit=NOINHERIT
else
    fail
fi
users=$(printf 'turas_%s,' $roles)
users=${users%,}
case "$2" in *[!0123456789abcdef]*) fail ;; esac
[ "${#2}" -eq 32 ] || fail
[ -f /.dockerenv ] && [ -d /sys/class/net/lo ] || fail
for interface in /sys/class/net/*; do
    [ "$interface" = /sys/class/net/lo ] || fail
done

database=turas_$1
host=turas-$2.invalid
bin=/usr/lib/postgresql/18/bin
data=/var/lib/postgresql/turas
socket=/var/run/postgresql
credentials=/private/credentials
as_postgres() { runuser -u postgres -- "$@"; }
peer() {
    as_postgres "$bin/psql" -X -q -w -v ON_ERROR_STOP=1 -h "$socket" -p 5432 -U postgres "$@"
}

# Exclusive creation is the one-shot guard. The runner copies only the roles
# needed for each operation to another directory, never this root-only vault.
cd /
mkdir -m 0711 /private
mkdir -m 0700 "$credentials" "$data"
mkdir -m 0755 /etc/turas
chown postgres:postgres "$data"
[ -d "$socket" ] && [ ! -L "$socket" ] && [ "$(stat -c %U "$socket")" = postgres ] || fail
chmod 0700 "$socket"
as_postgres "$bin/initdb" -D "$data" --locale=C --encoding=UTF8 \
    --auth-local=peer --auth-host=scram-sha-256 </dev/null >/dev/null

as_postgres openssl req -new -newkey rsa:3072 -nodes -x509 -sha256 -days 1 \
    -subj "/CN=$host" -addext "subjectAltName=DNS:$host" \
    -addext 'basicConstraints=critical,CA:FALSE' -addext 'extendedKeyUsage=serverAuth' \
    -keyout "$data/server.key" -out "$data/server.crt" </dev/null 2>/dev/null
chmod 0600 "$data/server.key"
install -o root -g root -m 0644 "$data/server.crt" /etc/turas/server.crt

cat >>"$data/postgresql.conf" <<'CONFIG'
listen_addresses = '127.0.0.1'
port = 5432
unix_socket_directories = '/var/run/postgresql'
unix_socket_permissions = 0700
ssl = on
ssl_min_protocol_version = 'TLSv1.2'
password_encryption = 'scram-sha-256'
log_statement = 'none'
log_min_error_statement = 'panic'
CONFIG
# No catch-all rule: plaintext TCP, other databases and all other roles fail.
cat >"$data/pg_hba.conf" <<HBA
local   all        postgres                                 peer
hostssl $database  $users 127.0.0.1/32 scram-sha-256
HBA

# Only this newly initialized directory can be stopped on failure. Leave the
# failed container and its private files for the supervisor to retire together.
trap 'as_postgres "$bin/pg_ctl" -D "$data" -m fast -w -t 20 stop </dev/null >/dev/null 2>&1 || :' EXIT
trap 'exit 1' HUP INT TERM
as_postgres "$bin/pg_ctl" -D "$data" -l "$data/postgres.log" -w -t 30 start </dev/null >/dev/null
peer -d postgres <<SQL
CREATE DATABASE $database TEMPLATE template0;
REVOKE ALL ON DATABASE $database FROM PUBLIC;
SELECT format('CREATE ROLE %I NOLOGIN $inherit', name)
  FROM unnest(string_to_array('$users', ',')) AS roles(name) \gexec
GRANT CONNECT ON DATABASE $database TO $users;
GRANT CREATE ON DATABASE $database TO turas_migrator;
SQL
peer -d "$database" <<'SQL'
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE EXTENSION vector WITH SCHEMA public VERSION '0.8.7';
GRANT USAGE ON SCHEMA public TO turas_migrator;
SQL

# With no TTY, psql reads both password prompts from its private stdin and
# sends a SCRAM verifier, not the plaintext, to PostgreSQL. No shell variable,
# argument, exported setting or SQL script contains a password.
for role in $roles; do
    file=$credentials/$role
    openssl rand -hex 32 | tr -d '\n' >"$file"
    [ "$(wc -c <"$file")" -eq 64 ] || fail
    { cat "$file"; printf '\n'; cat "$file"; printf '\n'; } |
        peer -d "$database" -c "\\password turas_$role" >/dev/null 2>&1
    chown 1001:1001 "$file"
    chmod 0400 "$file"
done

# Enable the selected logins atomically, and only after confirming SCRAM storage.
peer -d "$database" <<SQL
BEGIN;
DO \$\$
DECLARE names text[] := string_to_array('$users', ',');
BEGIN
    IF (SELECT count(*) FROM pg_authid
        WHERE rolname = ANY(names) AND rolpassword LIKE 'SCRAM-SHA-256\$%') <> cardinality(names) THEN
        RAISE EXCEPTION 'incomplete SCRAM setup';
    END IF;
END;
\$\$;
SELECT format('ALTER ROLE %I LOGIN', name)
  FROM unnest(string_to_array('$users', ',')) AS roles(name) \gexec
COMMIT;
SQL
trap - EXIT HUP INT TERM
