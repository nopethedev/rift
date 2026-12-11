import { requireProfile } from "@/server/auth";
import { WebStreamScreen } from "./screen";

export const metadata = { title: "Streaming" };
export const dynamic = "force-dynamic";

export default async function WebStreamPage({ params }: { params: Promise<{ id: string }> }) {
  await requireProfile(); // the API enforces on-demand access and ownership
  const { id } = await params;
  return <WebStreamScreen id={id} />;
}
