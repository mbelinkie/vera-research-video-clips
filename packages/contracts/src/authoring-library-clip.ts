import { z } from "zod";
import {
  ClipTagNameSchema,
  NotesSchema,
  SourceKindSchema,
  TitleSchema,
} from "./library.js";
import { LocalFileIdentitySchema } from "./local-file-identity.js";
import { LibraryImportProvenanceSchema } from "./library-import.js";

const IdSchema = z.uuid();
const VersionSchema = z.number().int().positive();
const TimestampSchema = z.iso.datetime({ offset: true });

/**
 * A clip stored only as a Library item, as Authoring reads it (#1015).
 * `form` tells it apart from a logged clip. It has no transcript evidence:
 * `text` is the clip's own words, with no claim about when each was said.
 */
export const AuthoringLibraryClipSchema = z
  .strictObject({
    form: z.literal("library_item"),
    id: IdSchema,
    projectId: IdSchema,
    version: VersionSchema,
    source: z.strictObject({
      id: IdSchema,
      version: VersionSchema,
      kind: SourceKindSchema,
      /** Absent when nobody has named the source; never guessed. */
      title: TitleSchema.optional(),
      url: z.url().optional(),
      durationMs: z.number().int().nonnegative().optional(),
      /** The original's identity when it is a file on someone's Mac. */
      localFile: LocalFileIdentitySchema.optional(),
    }),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    title: TitleSchema.optional(),
    text: z.string().min(1).optional(),
    originalText: z.string().min(1).optional(),
    speaker: z.string().min(1).optional(),
    notes: NotesSchema,
    tags: z.array(ClipTagNameSchema),
    /** Hidden from the default Library view for the whole team. */
    hidden: z.boolean(),
    createdBy: IdSchema,
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    importProvenance: LibraryImportProvenanceSchema.optional(),
  })
  .refine(({ startMs, endMs }) => startMs < endMs, {
    path: ["endMs"],
    message: "End time must be after start time.",
  });
export type AuthoringLibraryClip = z.infer<typeof AuthoringLibraryClipSchema>;

export const AuthoringLibraryClipQuerySchema = z.strictObject({
  version: z.coerce.number().int().positive().max(2_147_483_647),
});
export type AuthoringLibraryClipQuery = z.infer<
  typeof AuthoringLibraryClipQuerySchema
>;
