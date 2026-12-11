import { redirect } from "next/navigation";

export default async function AccountSshContinue({ searchParams }: { searchParams: Promise<{ id?: string; token?: string }> }) {
  const { id, token } = await searchParams;
  const query = new URLSearchParams();
  if (id) query.set("id", id);
  if (token) query.set("token", token);
  redirect(`/account-ssh/approve?${query}`);
}
