#!/bin/bash
set -e

# Function to log with timestamp
log() {
    echo "[$(date +'%Y-%m-%d %H:%M:%S')] $1"
}

# Function to get secret value from either Docker secret file or environment variable
get_secret() {
    local secret_name=$1
    local env_var=$2
    local default_value=${3:-""}
    local secret_path="/run/secrets/$secret_name"
    
    if [ -f "$secret_path" ]; then
        cat "$secret_path"
    elif [ ! -z "${!env_var}" ]; then
        echo "${!env_var}"
    else
        echo "$default_value"
    fi
}

# Run a readiness probe so that a stop signal can interrupt it. Bash holds a trap
# back until a foreground command returns, and a probe of an unreachable host can
# take minutes.
interruptible() {
    "$@" &
    wait $!
}

# Succeeds if a TCP connection to host $1, port $2 opens. bash /dev/tcp avoids
# needing a temporal CLI or nc in the image.
tcp_port_open() (
    exec 3<>"/dev/tcp/$1/$2"
)

# Function to check if postgres is ready
wait_for_postgres() {
    log "Waiting for PostgreSQL to be ready..."
    local db_password_server=$(get_secret "db_password_server" "DB_PASSWORD_SERVER")
    local readiness_user=${DB_USER_ADMIN:-${DB_USER_SERVER:-postgres}}
    until interruptible pg_isready -h ${DB_HOST:-postgres} -p ${DB_PORT:-5432} -U "$readiness_user" 2>/dev/null; do
        log "PostgreSQL is unavailable - sleeping"
        sleep 1
    done
    log "PostgreSQL is up and running!"
}

# Function to check if redis is ready
wait_for_redis() {
    log "Waiting for Redis to be ready..."
    local redis_password=$(get_secret "redis_password" "REDIS_PASSWORD")
    if [ -n "$redis_password" ]; then
        until interruptible redis-cli -h ${REDIS_HOST:-redis} -p ${REDIS_PORT:-6379} -a "$redis_password" ping 2>/dev/null; do
            log "Redis is unavailable - sleeping"
            sleep 1
        done
    else
        until interruptible redis-cli -h ${REDIS_HOST:-redis} -p ${REDIS_PORT:-6379} ping 2>/dev/null; do
            log "Redis is unavailable - sleeping"
            sleep 1
        done
    fi
    log "Redis is up and running!"
}

# Function to check if the Temporal frontend is accepting connections.
# The v2 workflow runtime connects to Temporal as its first action and does NOT
# retry: if the frontend isn't up yet (a common startup-ordering race), the
# worker process exits. Wait for it here, like postgres/redis, so the race never
# crashes the worker. Set WAIT_FOR_TEMPORAL=false to skip (non-Temporal setups).
wait_for_temporal() {
    if [ "${WAIT_FOR_TEMPORAL:-true}" != "true" ]; then
        log "Skipping Temporal readiness wait (WAIT_FOR_TEMPORAL=${WAIT_FOR_TEMPORAL})"
        return 0
    fi
    local address="${TEMPORAL_ADDRESS:-temporal-frontend.temporal.svc.cluster.local:7233}"
    local host="${address%%:*}"
    local port="${address##*:}"
    # Fall back to the default port if TEMPORAL_ADDRESS carried no ":port".
    [ "$port" = "$host" ] && port=7233
    log "Waiting for Temporal frontend at ${host}:${port} to be ready..."
    until interruptible tcp_port_open "$host" "$port" 2>/dev/null; do
        log "Temporal is unavailable - sleeping"
        sleep 1
    done
    log "Temporal is up and running!"
}

# Production only. Bash is PID 1 in the container, so a stop signal reaches the
# worker only if this script passes it on.
worker_pid=""
signal_received=false
stop_requested=false

forward_signal() {
    local signal=$1
    signal_received=true
    stop_requested=true

    if [ -z "$worker_pid" ]; then
        log "Received SIG$signal before the worker started, exiting"
        exit $((128 + $(kill -l "$signal")))
    fi

    log "Received SIG$signal, forwarding it to the worker"
    kill -s "$signal" "$worker_pid" 2>/dev/null || true
}

# Run the worker and return its exit status once it has really exited. Bash stays
# PID 1 rather than exec'ing node: the worker installs its signal handlers only
# after it has started, and as PID 1 it would ignore a signal until then.
run_worker() {
    local status

    node . &
    worker_pid=$!

    while true; do
        signal_received=false
        status=0
        wait "$worker_pid" || status=$?
        # A trapped signal interrupts wait, so wait again for the worker's own status
        [ "$signal_received" = true ] || return "$status"
    done
}

# Function to start the workflow worker
start_workflow_worker() {
    # Set up application database connection using app_user
    local db_password_server=$(get_secret "db_password_server" "DB_PASSWORD_SERVER")
    export DATABASE_URL="postgresql://$DB_USER_SERVER:$db_password_server@${DB_HOST:-postgres}:${DB_PORT:-5432}/${DB_NAME_SERVER:-server}"
    
    # Set NEXTAUTH_SECRET from Docker secret if not already set
    log "Setting NEXTAUTH_SECRET from secret file..."
    export NEXTAUTH_SECRET=$(get_secret "nextauth_secret" "NEXTAUTH_SECRET")
    
    log "Starting workflow worker..."
    
    # Start the workflow worker process
    log "DEV_MODE is set to: '$DEV_MODE'"
    if [ "$DEV_MODE" = "true" ]; then
        log "Starting workflow worker in DEVELOPMENT mode with hot reload..."
        cd /app/services/workflow-worker && npm run dev || return 1
    else
        log "Starting workflow worker in PRODUCTION mode..."
        cd /app/services/workflow-worker && run_worker
    fi
}

# Main startup process
main() {
    log "Initializing workflow worker..."
    
    # Wait for dependencies
    wait_for_postgres
    wait_for_redis
    wait_for_temporal

    # Start the workflow worker
    start_workflow_worker
}

# Development mode keeps the default signal handling
if [ "$DEV_MODE" != "true" ]; then
    trap 'forward_signal TERM' TERM
    trap 'forward_signal INT' INT
fi

# Execute main function with error handling
status=0
main || status=$?

if [ "$status" -ne 0 ]; then
    log "Error: Workflow worker exited with status $status"
    # Exit non-zero so Kubernetes restarts the container (and the liveness probe
    # catches a worker that wedged after start). Hanging here instead would mask
    # the failure: with no process to fail a probe, k8s reports the pod healthy
    # forever. Set DEBUG_HANG_ON_FAILURE=true to keep the container up for
    # interactive debugging instead. A requested stop never hangs.
    if [ "${DEBUG_HANG_ON_FAILURE:-false}" = "true" ] && [ "$stop_requested" = false ]; then
        log "DEBUG_HANG_ON_FAILURE=true - sleeping to keep the container running for debugging"
        if [ "$DEV_MODE" != "true" ]; then
            trap "exit $status" TERM INT
        fi
        while true; do
            sleep 3600 &  # Sleep for 1 hour
            wait $!
        done
    fi
fi
exit "$status"
