import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Oxygen AI — Admin",
  description: "Provider, model and local-runtime administration",
  robots: { index: false, follow: false },
};

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
