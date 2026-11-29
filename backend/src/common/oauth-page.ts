export function oauthPage(title: "Bullshift sign-in" | "Google" | "MCP" | "Notion", body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=contain">
  <meta name="theme-color" content="#ffffff">
  <meta name="color-scheme" content="light">
  <title>${title}</title>
</head>
<body>${body}</body>
</html>`;
}
