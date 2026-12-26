#!/bin/sh
set -e

cd /app/services/email-service
# exec, so that Node is PID 1 in the container and receives the stop signal itself
exec node dist/services/email-service/src/index.js
