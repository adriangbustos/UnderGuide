import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Underclassmen Opportunities",
  description:
    "Search internships, fellowships, research, and other early-career opportunities from multiple public sources.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
