# OAuth Client Bootstrap SOP

This document describes the Standard Operating Procedure for creating OAuth clients in Dovecote after DCR (Dynamic Client Registration) has been closed.

## Prerequisites

- Admin token (`ADMIN_REVOKE_TOKEN`) must be set in the environment
- Access to Cloudflare Workers secrets management (via `bunx cf`)
- Production deployment URL

## Procedure

### Step 1: Enable Bootstrap Endpoint

Set the feature flag to enable the bootstrap endpoint:

```bash
echo '{"secrets":{"ENABLE_CLIENT_BOOTSTRAP":{"type":"secret_text","text":"1"}}}' \
  | bunx cf workers secrets bulk-edit --worker dovecote --file /dev/stdin
```

### Step 2: Create OAuth Client

Use the admin bootstrap endpoint to create a new OAuth client:

```bash
curl -X POST https://<your-deployment-url>/admin/bootstrap-client \
  -H "Authorization: Bearer $ADMIN_REVOKE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "clientName": "My MCP Client",
    "redirectUris": ["https://claude.ai/api/mcp/auth_callback"]
  }'
```

**Example response:**

```json
{
  "client_id": "abc123..."
}
```

**Save the `client_id`** — you will need it for the next steps.

### Step 3: Disable Bootstrap Endpoint

Immediately delete the feature flag to disable the endpoint:

```bash
bunx cf workers secrets delete ENABLE_CLIENT_BOOTSTRAP --worker dovecote
```

### Step 4: Verify Security

Confirm that the bootstrap endpoint is no longer accessible:

```bash
curl -i https://<your-deployment-url>/admin/bootstrap-client \
  -X POST \
  -H "Authorization: Bearer $ADMIN_REVOKE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

**Expected result:** `404 Not Found` with plain text response (not JSON)

### Step 5: Configure Client

Claude.ai normally needs no bootstrapped client: a connector with only the `/mcp` URL and an empty OAuth client ID reaches dovecote's authorization page through Claude.ai's client metadata document (see the README). Use a bootstrapped client as the fallback when that fails, by pasting the `client_id` into the Claude.ai MCP connector configuration:

1. Open Claude.ai
2. Navigate to MCP Settings
3. Add new server configuration
4. Paste the `client_id` in the "OAuth Client ID" field (Advanced settings)
5. Save configuration

## Fallback: Temporary DCR Window

If the bootstrap endpoint fails or is unavailable, you may temporarily re-enable DCR:

1. **Re-open the registration endpoint** (code change required):
   - In `src/index.ts`, temporarily add `clientRegistrationEndpoint: "/register"` and `disallowPublicClientRegistration: false` to the options `oauthOptionsFor` returns, and add `"/register"` to `oauthPaths`
   - Deploy the change
2. **Use DCR** within a 5-minute window:
   ```bash
   curl -X POST https://<your-deployment-url>/register \
     -H "Content-Type: application/json" \
     -d '{
       "client_name": "My MCP Client",
       "redirect_uris": ["https://claude.ai/api/mcp/auth_callback"],
       "token_endpoint_auth_method": "none"
     }'
   ```
3. **Immediately close it again**:
   - Revert the step 1 change
   - Redeploy

**Note:** While the window is open, anyone can register a client without authentication, public or confidential. This is the hole that removing `/register` closed. Use only when the bootstrap endpoint is unavailable.

## Security Considerations

- **Rate limit:** 5 requests per 60 seconds per IP address (separate from revoke endpoint)
- **Auth token:** Same token as revoke endpoint (`ADMIN_REVOKE_TOKEN`), timing-safe comparison
- **Audit trail:** All bootstrap attempts (success and failure) are logged with reason codes
- **Flag-gated:** Endpoint returns 404 (indistinguishable from catch-all) when flag is not set to `"1"`
- **Public clients only:** Bootstrap creates clients with `tokenEndpointAuthMethod: "none"` (no secret)

## Threat Model Reference

This procedure addresses:

- **T16:** Public DCR abuse risk (OQ-A resolution: close DCR, operator-provisioned clients only)

## Related Documentation

- [README: Security](../README.md#security)
- [Deployment Runbook](./deploy-runbook.md)
