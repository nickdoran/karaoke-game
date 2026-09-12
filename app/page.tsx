import Link from "next/link";

export default function LandingPage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col items-center justify-center gap-10 p-8 text-center">
      <div>
        <h1 className="text-5xl font-black tracking-tight sm:text-6xl">Karaoke Bracket</h1>
        <p className="mt-3 text-lg text-white/70">
          A 1v1 karaoke tournament for your living room.
        </p>
      </div>
      <div className="flex w-full flex-col gap-4 sm:flex-row">
        <Link
          href="/host"
          className="flex-1 rounded-2xl border-2 border-white/20 bg-white/5 px-6 py-8 text-2xl font-bold hover:bg-white/10"
        >
          Host on this screen
        </Link>
        <Link
          href="/room"
          className="flex-1 rounded-2xl border-2 border-white/20 bg-white/5 px-6 py-8 text-2xl font-bold hover:bg-white/10"
        >
          Join with your phone
        </Link>
      </div>
    </main>
  );
}
