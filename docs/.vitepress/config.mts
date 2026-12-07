import { defineConfig } from "vitepress";

// GitHub Pages serves the project site under /drime-notion/. Override with DOCS_BASE=/ for a custom domain.
const base = process.env.DOCS_BASE ?? "/drime-notion/";

export default defineConfig({
  title: "drime-notion",
  description: "Migrate, back up and sync Notion <-> Drime Pages.",
  base,
  cleanUrls: true,
  lastUpdated: false,
  head: [["link", { rel: "icon", href: `${base}favicon.svg` }]],
  themeConfig: {
    nav: [
      { text: "Get started", link: "/getting-started" },
      { text: "CLI", link: "/cli" },
      { text: "Fidelity", link: "/fidelity" },
      { text: "GitHub", link: "https://github.com/vaddisrinivas/drime-notion" },
    ],
    sidebar: [
      {
        text: "Guide",
        items: [
          { text: "Getting started", link: "/getting-started" },
          { text: "Migrating your wiki", link: "/migrate-your-wiki" },
          { text: "Databases & row bodies", link: "/databases" },
          { text: "Safety: dry-run, ID map, rollback", link: "/safety" },
          { text: "FAQ & troubleshooting", link: "/faq" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "CLI reference", link: "/cli" },
          { text: "Fidelity matrix", link: "/fidelity" },
        ],
      },
      {
        text: "Integrations",
        items: [
          { text: "Browser extension", link: "/extension" },
          { text: "MCP server", link: "/mcp" },
          { text: "GitHub Action", link: "/github-action" },
        ],
      },
      {
        text: "Chrome Web Store",
        items: [
          { text: "Listing copy", link: "/store/listing" },
          { text: "Privacy policy", link: "/store/privacy-policy" },
          { text: "Permissions & single purpose", link: "/store/permissions" },
        ],
      },
    ],
    socialLinks: [{ icon: "github", link: "https://github.com/vaddisrinivas/drime-notion" }],
    editLink: { pattern: "https://github.com/vaddisrinivas/drime-notion/edit/main/docs/:path" },
    search: { provider: "local" },
    footer: { message: "MIT licensed", copyright: "drime-notion contributors" },
  },
});
