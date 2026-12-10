/** @type {import('next').NextConfig} */
const nextConfig = {
  // State lives in this process's memory: run as ONE long-lived Node server (not serverless).
  serverExternalPackages: ["@anthropic-ai/sdk", "pg"],
};
export default nextConfig;
