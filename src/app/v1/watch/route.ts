import { solo } from "@/server/solo/session";
import { feed } from "@/server/solo/watch";

export const GET = solo("profile", ({ profile }) => feed(profile.id));
