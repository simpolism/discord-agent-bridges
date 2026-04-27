# Release Checklist

- Remove room-specific environment files and local deployment names
- Remove local paths and machine assumptions
- Check for committed runtime artifacts (`logs/`, `sessions.json`, `*.pid`, `attachments/`)
- Document any credentials-adjacent behavior and provide opt-out env flags
- Review hardcoded binary names and optional dependency fallbacks
- Verify each bridge runs from its package directory with only `.env.example` as guidance
- Replace any remaining private nomenclature in comments or docs
