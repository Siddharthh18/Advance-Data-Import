import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Data Import",
  description: "Import, review, and clean large spreadsheets with your team.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
