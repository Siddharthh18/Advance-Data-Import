/** @type {import('next').NextConfig} */
const nextConfig = {
  // Allow the Next.js dev server to be reached through a tunnel (ngrok, etc.).
  // Without this, Next 16 blocks cross-origin dev requests, so the page's
  // JavaScript never hydrates and buttons like "Continue with Google" don't
  // respond. Add your exact ngrok host too if the wildcard isn't matched.
  allowedDevOrigins: [
    "nonsubconscious-ardelle-nonplussedly.ngrok-free.dev", // exact host is the most reliable match
    "*.ngrok-free.dev",
    "*.ngrok-free.app",
    "*.ngrok.app",
    "*.ngrok.io",
  ],
};

export default nextConfig;
