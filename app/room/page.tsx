import { Suspense } from "react";
import RoomClient from "./RoomClient";

export default function RoomPage() {
  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center p-6">
          <div className="text-white/60">Loading…</div>
        </main>
      }
    >
      <RoomClient />
    </Suspense>
  );
}
