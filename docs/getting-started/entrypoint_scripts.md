# Service Entry Point Scripts

This document describes the entrypoint script structure implemented for each service in the Docker Compose setup.

## Overview

Each service has a dedicated entrypoint script that handles initialization, dependency checks, and startup procedures. This approach provides:

- Better error handling and logging
- Proper dependency management
- Consistent startup procedures
- Clear separation of concerns

## Script Locations

- `setup/entrypoint.sh`: Database initialization and migrations
- `redis/entrypoint.sh`: Redis server configuration and startup
- `hocuspocus/entrypoint.sh`: Hocuspocus service initialization
- `server/entrypoint.sh`: Main server startup and health checks
- `services/email-service/entrypoint.sh`: Inbound email service startup
- `services/workflow-worker/entrypoint.sh`: Workflow worker startup and dependency checks

## Common Features

Each script includes:

1. Error handling with `set -e`
2. Timestamp-based logging
3. Health checks for dependencies
4. Environment-specific behavior (development/production)

## Service-Specific Details

### Setup Service
- Handles database creation
- Runs migrations
- Seeds initial data
- Waits for PostgreSQL to be ready

### Redis Service
- Creates runtime configuration
- Securely handles passwords from secrets
- Configures persistence and logging
- Sets up performance tuning

### Hocuspocus Service
- Checks PostgreSQL and Redis dependencies
- Handles development/production modes
- Provides health check endpoint
- Manages WebSocket connections

### Server Service
- Displays version information
- Checks all service dependencies
- Handles development/production modes
- Provides comprehensive logging
- In production, forwards SIGTERM and SIGINT to the server, waits for its shutdown to finish and exits with its status
- In production, ends the container whenever the server process ends. Set `DEBUG_HANG_ON_FAILURE=true` to keep the container up after a failure for debugging

### Email Service
- Replaces the shell with the Node process (`exec`), so SIGTERM and SIGINT reach it directly and its exit status is the container's

### Workflow Worker
- Waits for PostgreSQL, Redis and Temporal; a stop signal during a wait ends the container with 128 + the signal number
- In production, forwards SIGTERM and SIGINT to the worker, waits for its shutdown to finish and exits with its status
- Ends the container non-zero when the worker fails. Set `DEBUG_HANG_ON_FAILURE=true` to keep the container up after a failure for debugging
- With `DEV_MODE=true`, signals are not forwarded

The Helm charts run `exec node .` instead of these scripts when Vault is enabled.

## Usage

The entrypoint scripts are automatically executed when their respective containers start. No manual intervention is required.

### Development Mode

```bash
docker-compose up
```

The scripts will:
1. Check dependencies
2. Initialize services
3. Start in development mode with hot reloading

### Production Mode

```bash
docker-compose -f docker-compose.yaml up
```

The scripts will:
1. Perform thorough health checks
2. Initialize with production settings
3. Start services with optimized configurations

## Error Handling

All scripts implement proper error handling:
- Descriptive error messages
- Non-zero exit codes on failure
- Dependency timeout handling
- Graceful shutdown procedures

## Logging

Consistent logging format across all scripts:
- Timestamp prefixes
- Service identification
- Status updates
- Error details when applicable

## Security

Security measures implemented:
- Secrets management
- No hardcoded credentials
- Proper file permissions
- Non-root user execution where applicable

## Maintenance

When updating the scripts:
1. Maintain the error handling patterns
2. Keep the logging format consistent
3. Update dependency checks as needed
4. Test both development and production modes
