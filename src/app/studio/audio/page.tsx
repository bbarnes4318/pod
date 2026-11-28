import { fetchMyAudioLibrary } from "./actions";
import StudioPageHeader from "../StudioPageHeader";
import AudioLibrary from "./AudioLibrary";
import { parseLibraryParams } from "@/lib/audio/libraryParams";
import "../library.css";

export const dynamic = "force-dynamic";

// My Audio Library (Prompt 6): the owner-facing view of their private sound
// assets + the shared system library. Auth comes from the studio layout
// (NextAuth); the actions re-verify the session on every call.
// Filters, sort and page live in the URL (the source of truth) and are applied
// on the server, so a reload or a shared link shows the same view.
export default async function AudioLibraryPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const data = await fetchMyAudioLibrary(sp);
  return (
    <div className="fadeUp audioLibraryPage">
      <StudioPageHeader
        title="Audio library"
        subtitle="Intros, outros, beds, stingers and reaction SFX: your own uploads and the shared system library."
      />
      {data.success ? (
        <AudioLibrary
          initialAssets={data.assets ?? []}
          podcasts={data.podcasts ?? []}
          usage={data.usage ?? {}}
          meta={data.meta ?? {}}
          paging={data.paging!}
          params={parseLibraryParams(sp)}
        />
      ) : (
        <p role="alert" data-testid="library-error">{data.error}</p>
      )}
    </div>
  );
}
