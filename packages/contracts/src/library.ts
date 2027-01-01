import { z } from "zod";
import {
  LibraryImportCopyStatusSchema,
  LibraryImportProvenanceSchema,
} from "./library-import.ts";
import { ProjectRoleSchema } from "./project-role.ts";
import { LocalFileDetailsSchema } from "./local-file-identity.ts";

const IdSchema = z.uuid();
const TimestampSchema = z.iso.datetime({ offset: true });
const VersionSchema = z.number().int().positive();
const TextSchema = z
  .string()
  .refine((text) => !text.includes("\0"), "Text cannot contain NUL.");
export const WebUrlSchema = z
  .url({ protocol: /^https?$/ })
  .pipe(TextSchema.max(4096));
const ProviderMediaIdSchema = z.string().trim().min(1).max(256);
export const TitleSchema = TextSchema.trim().min(1).max(500);
export const NotesSchema = TextSchema.max(20_000);
export const IdempotencyKeySchema = TextSchema.trim()
  .min(1)
  .max(512)
  .optional();
const ExcerptSchema = TextSchema.min(1)
  .max(100_000)
  .refine((text) => text.trim().length > 0, "Text cannot be blank.");

export const ClipTagNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value), {
    message: "Clip tags cannot contain control characters.",
  });

export const TopicsSchema = z.array(ClipTagNameSchema).max(50);

export const SourceIdentityV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  provider: z.enum(["youtube", "tiktok", "instagram", "facebook"]),
  providerMediaId: ProviderMediaIdSchema,
  canonicalUrl: z.url(),
});

const SourceIdentityWriteSchema = SourceIdentityV1Schema.extend({
  providerMediaId: TextSchema.trim().min(1).max(256),
  canonicalUrl: WebUrlSchema,
});

export const SourceKindSchema = z.enum([
  "youtube",
  "web_page",
  "pdf",
  "offline",
  "image",
  "audio",
  "local_video",
  "provider_video",
]);

export const ItemKindSchema = z.enum(["clip", "quote", "still", "audio"]);

/** Positive counts, in first-occurrence order of the source's newest-first items. */
export const SourceLoggedCountsSchema = z
  .array(
    z.strictObject({
      kind: ItemKindSchema,
      count: z.number().int().positive(),
    }),
  )
  .max(ItemKindSchema.options.length)
  .refine(
    (counts) => new Set(counts.map(({ kind }) => kind)).size === counts.length,
    "Duplicate logged item kind.",
  );
export type SourceLoggedCounts = z.infer<typeof SourceLoggedCountsSchema>;

export const SourceCountsSchema = z.strictObject({
  visible: z.number().int().nonnegative(),
  hidden: z.number().int().nonnegative(),
});
export type SourceCounts = z.infer<typeof SourceCountsSchema>;

/** Every logged item in a project (hidden ones included), counted by the server. */
export const ItemCountSchema = z.strictObject({
  total: z.number().int().nonnegative(),
});
export type ItemCount = z.infer<typeof ItemCountSchema>;

const CitationStateSchema = z.enum(["automatic", "confirmed"]);
function citationField<T extends z.ZodType>(value: T) {
  return z.strictObject({ value, state: CitationStateSchema });
}

const BibliographyFields = {
  title: citationField(TitleSchema),
  authors: citationField(
    z.array(TextSchema.trim().min(1).max(300)).min(1).max(50),
  ),
  publication: citationField(TitleSchema),
  publisher: citationField(TitleSchema),
  date: citationField(TextSchema.trim().min(1).max(100)),
  url: citationField(WebUrlSchema),
  credit: citationField(TextSchema.trim().min(1).max(2000)),
};

const BibliographyWriteSchema = z.strictObject(BibliographyFields).partial();
const BibliographyPatchSchema = z
  .strictObject({
    title: BibliographyFields.title.nullable(),
    authors: BibliographyFields.authors.nullable(),
    publication: BibliographyFields.publication.nullable(),
    publisher: BibliographyFields.publisher.nullable(),
    date: BibliographyFields.date.nullable(),
    url: BibliographyFields.url.nullable(),
    credit: BibliographyFields.credit.nullable(),
  })
  .partial();
const BibliographyReadSchema = z.strictObject({
  title: BibliographyFields.title.partial({ state: true }).optional(),
  authors: BibliographyFields.authors.partial({ state: true }).optional(),
  publication: BibliographyFields.publication
    .partial({ state: true })
    .optional(),
  publisher: BibliographyFields.publisher.partial({ state: true }).optional(),
  date: BibliographyFields.date.partial({ state: true }).optional(),
  url: citationField(z.url()).partial({ state: true }).optional(),
  credit: BibliographyFields.credit.partial({ state: true }).optional(),
});

const MediaDetails = {
  durationMs: z.number().int().nonnegative().optional(),
  sourceLanguage: TextSchema.min(2).max(35).optional(),
};
const VideoDetailsSchema = z.strictObject({
  ...MediaDetails,
  channel: TextSchema.trim().min(1).max(300).optional(),
});
const LicenceFields = {
  licence: TextSchema.trim().min(1).max(2000).optional(),
  usageNote: NotesSchema.optional(),
};
export const AudioRoleSchema = z.enum([
  "sound_effect",
  "ambience",
  "music",
  "speech",
]);
export const WebPageArticleImageSchema = z.strictObject({
  url: WebUrlSchema,
  caption: TextSchema.max(500),
  after: z.number().int().min(0).max(100_000),
});
export const WebPageExtractionSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ready"),
    text: ExcerptSchema,
    images: z.array(WebPageArticleImageSchema).max(8).optional(),
  }),
  z.strictObject({
    status: z.literal("failed"),
    reason: z.enum([
      "blocked",
      "unavailable",
      "not_html",
      "too_large",
      "timed_out",
      "no_article",
    ]),
  }),
]);
export type WebPageExtraction = z.infer<typeof WebPageExtractionSchema>;
export const RetryWebPageRequestSchema = z.strictObject({
  expectedVersion: VersionSchema,
});

export const webPageExtractionMessages = {
  blocked:
    "This address or page could not be accessed publicly. Add a typed quote or send the page from your browser.",
  unavailable:
    "The page could not be downloaded. Check the address or add a typed quote.",
  not_html:
    "The address did not return a supported HTML page. You can still add a typed quote.",
  too_large:
    "The page exceeded the extraction size limit. Add a typed quote from the page.",
  timed_out:
    "The page took too long to download. Try again or add a typed quote.",
  no_article:
    "No readable article text was found. You can still add a typed quote.",
} satisfies Record<
  Extract<
    z.infer<typeof WebPageExtractionSchema>,
    { status: "failed" }
  >["reason"],
  string
>;

const WebPageMetadataFields = {
  title: TitleSchema,
  authors: BibliographyFields.authors.shape.value,
  publication: TitleSchema,
  date: BibliographyFields.date.shape.value,
  url: WebUrlSchema,
};

export const MaxWebPageHtmlBytes = 1024 * 1024;
export const ImportWebPageRequestSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("public_url"),
    url: WebUrlSchema,
    idempotencyKey: IdempotencyKeySchema.optional(),
  }),
  z.strictObject({
    mode: z.literal("extension"),
    url: WebUrlSchema,
    html: TextSchema.max(MaxWebPageHtmlBytes),
    metadata: z.strictObject(WebPageMetadataFields).partial().default({}),
    idempotencyKey: IdempotencyKeySchema,
  }),
]);
export type ImportWebPageRequest = z.infer<typeof ImportWebPageRequestSchema>;

const OfflineSubtypeSchema = z.enum([
  "book",
  "print_article",
  "interview",
  "letter",
  "document",
  "other",
]);

const SourceDetailsByKind = {
  youtube: VideoDetailsSchema,
  provider_video: VideoDetailsSchema,
  web_page: z.strictObject({
    accessedDate: z.iso.date().optional(),
    submittedUrl: WebUrlSchema.optional(),
    extraction: WebPageExtractionSchema.optional(),
  }),
  pdf: z.strictObject({
    pageCount: z.number().int().positive().optional(),
  }),
  offline: z.strictObject({
    subtype: OfflineSubtypeSchema.optional(),
    notes: NotesSchema.optional(),
    /** Explicit entry method for a newly typed source; absent is unknown. */
    entry: z.literal("typed").optional(),
  }),
  image: z.strictObject({
    ...LicenceFields,
    localFile: LocalFileDetailsSchema.optional(),
    originalUrl: WebUrlSchema.optional(),
    pageUrl: WebUrlSchema.optional(),
    altText: TextSchema.max(2000).optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
  }),
  audio: z.strictObject({
    ...MediaDetails,
    localFile: LocalFileDetailsSchema.optional(),
    role: AudioRoleSchema.optional(),
  }),
  local_video: z.strictObject({
    ...MediaDetails,
    localFile: LocalFileDetailsSchema.optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
  }),
} satisfies Record<z.infer<typeof SourceKindSchema>, z.ZodType>;

const SourceDetailsSchema = z.union(Object.values(SourceDetailsByKind));
const SourceFields = {
  kind: SourceKindSchema,
  sourceIdentity: SourceIdentityV1Schema.optional(),
};

function sourceIdentityMatchesKind(
  kind: z.infer<typeof SourceKindSchema>,
  identity: z.infer<typeof SourceIdentityV1Schema>,
) {
  return (
    kind === (identity.provider === "youtube" ? "youtube" : "provider_video")
  );
}

function sourceDetailsMatchKind(source: {
  kind: z.infer<typeof SourceKindSchema>;
  details: z.infer<typeof SourceDetailsSchema>;
}) {
  return SourceDetailsByKind[source.kind].safeParse(source.details).success;
}

export const CreateSourceRequestSchema = z
  .strictObject({
    kind: SourceKindSchema,
    idempotencyKey: IdempotencyKeySchema,
    sourceIdentity: SourceIdentityWriteSchema.optional(),
    bibliography: BibliographyWriteSchema.default({}),
    details: SourceDetailsSchema.default({}),
  })
  .refine(
    ({ kind, sourceIdentity }) =>
      sourceIdentity
        ? kind === "youtube" &&
          sourceIdentity.providerMediaId.length <= 64 &&
          sourceIdentityMatchesKind(kind, sourceIdentity)
        : kind !== "youtube" && kind !== "provider_video",
    {
      path: ["sourceIdentity"],
      message: "Source identity must match the source kind.",
    },
  )
  .refine(sourceDetailsMatchKind, {
    path: ["details"],
    message: "Details must match the source kind.",
  });

export const UpdateSourceRequestSchema = z
  .strictObject({
    expectedVersion: VersionSchema,
    bibliography: BibliographyPatchSchema.optional(),
    details: SourceDetailsSchema.optional(),
    /** Hide the source from the Sources list for the whole team, or show it. */
    hidden: z.boolean().optional(),
  })
  .refine(
    ({ bibliography, details, hidden }) =>
      bibliography !== undefined ||
      details !== undefined ||
      hidden !== undefined,
    "Provide bibliography, details or hidden to update.",
  );

export const LibrarySourceSchema = z
  .strictObject({
    ...SourceFields,
    id: IdSchema,
    projectId: IdSchema,
    providerMediaId: ProviderMediaIdSchema.optional(),
    bibliography: BibliographyReadSchema,
    details: SourceDetailsSchema,
    version: VersionSchema,
    /**
     * When the source was added to the project. Null when that is unknown
     * (an older source with no record of it); never guessed.
     * Optional so payloads from older servers still parse.
     */
    addedAt: TimestampSchema.nullable().optional(),
    /** Authenticated original creator; null for historical sources. Optional for older servers. */
    addedBy: IdSchema.nullable().optional(),
    /** Hidden from the Sources list for the whole team. Optional, as addedAt. */
    hidden: z.boolean().optional(),
    /** Topics on the source itself, independent of logged items. */
    topics: TopicsSchema.optional(),
    /** Returned only on opted-in list reads; [] means no logged items. */
    loggedCounts: SourceLoggedCountsSchema.optional(),
  })
  .refine(
    ({ kind, sourceIdentity, providerMediaId }) =>
      sourceIdentity
        ? providerMediaId === undefined &&
          sourceIdentityMatchesKind(kind, sourceIdentity)
        : providerMediaId === undefined ||
          kind === "youtube" ||
          kind === "provider_video",
    {
      path: ["sourceIdentity"],
      message: "Source identity must match the source kind.",
    },
  )
  .refine(sourceDetailsMatchKind, {
    path: ["details"],
    message: "Details must match the source kind.",
  });

const TimedContentFields = {
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().positive(),
  title: TitleSchema.optional(),
  text: ExcerptSchema.optional(),
  originalText: ExcerptSchema.optional(),
  speaker: TextSchema.trim().min(1).max(300).optional(),
};

function hasOrderedBounds(content: { startMs: number; endMs: number }) {
  return content.startMs < content.endMs;
}

const ClipContentSchema = z
  .strictObject({
    ...TimedContentFields,
    transcriptSelection: z
      .strictObject({
        startMs: TimedContentFields.startMs,
        endMs: TimedContentFields.endMs,
        timingPrecision: z.literal("cue"),
      })
      .refine(hasOrderedBounds)
      .optional(),
  })
  .refine(hasOrderedBounds, {
    path: ["endMs"],
    message: "End time must be after start time.",
  });
const AudioContentSchema = z
  .strictObject({ ...TimedContentFields, role: AudioRoleSchema.optional() })
  .refine(hasOrderedBounds, {
    path: ["endMs"],
    message: "End time must be after start time.",
  });
export const QuoteContentSchema = z.strictObject({
  text: ExcerptSchema,
  speaker: TextSchema.trim().min(1).max(300).optional(),
  title: TitleSchema.optional(),
  speakerTitle: TitleSchema.optional(),
  location: TextSchema.trim().min(1).max(500).optional(),
  surroundingWords: z
    .strictObject({
      before: TextSchema.max(5000).optional(),
      after: TextSchema.max(5000).optional(),
    })
    .optional(),
  // Normalized rectangles on the passage picture or PDF page.
  highlight: z
    .strictObject({
      page: z.number().int().positive().optional(),
      rectangles: z
        .array(
          z
            .strictObject({
              x: z.number().min(0).max(1),
              y: z.number().min(0).max(1),
              width: z.number().gt(0).max(1),
              height: z.number().gt(0).max(1),
            })
            .refine(
              ({ x, y, width, height }) => x + width <= 1 && y + height <= 1,
              "Highlight must fit within the image or page.",
            ),
        )
        .min(1)
        .max(200),
    })
    .optional(),
  citationOverride: TextSchema.max(20_000).optional(),
});
const DisplayTextSchema = TextSchema.max(100_000);
const StillContentSchema = z.strictObject({
  ...LicenceFields,
  title: TitleSchema.optional(),
  credit: TextSchema.trim().min(1).max(2000).optional(),
});

export const StillCropSchema = z
  .strictObject({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().gt(0).max(1),
    height: z.number().gt(0).max(1),
  })
  .refine(
    ({ x, y, width, height }) => x + width <= 1 && y + height <= 1,
    "Crop must fit within the image.",
  );

export const StillProvenanceUrlSchema = WebUrlSchema.refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password;
}, "Image provenance URLs must not contain credentials.");

export const MaxAudioBytes = 50 * 1024 * 1024;
export const MaxAudioDurationMs = 30 * 60 * 1000;
// Local video speech is extracted as 16-bit 16 kHz mono WAV: about 57.6 MB for
// the 30-minute limit, so it needs more room than the 50 MiB upload cap.
export const MaxSpeechWavBytes =
  44 + (MaxAudioDurationMs / 1000) * 16_000 * 2 + 1024 * 1024;
export const AudioPreviewLimitMs = 15_000;
export const AudioPeakCount = 256;
/** One byte per peak: at most 0.11 s of a 30-minute sound per point. */
export const AudioWaveformDetailCount = 16_384;
/**
 * Fine waveform peaks, stored and served beside the manifest. The manifest is a
 * strict shape that installed apps already parse, so it keeps its 256 peaks.
 */
export const AudioWaveformDetailSchema = z
  .base64()
  .length(Math.ceil(AudioWaveformDetailCount / 3) * 4);
export const AudioWaveformSchema = z.object({
  detail: AudioWaveformDetailSchema.nullable(),
});
/** Expects AudioWaveformDetailCount peaks from 0 to 1. */
export function encodeAudioWaveformDetail(peaks: readonly number[]) {
  let bytes = "";
  for (const peak of peaks)
    bytes += String.fromCharCode(
      Math.round(Math.min(1, Math.max(0, peak || 0)) * 255),
    );
  return AudioWaveformDetailSchema.parse(btoa(bytes));
}
export function decodeAudioWaveformDetail(detail: string) {
  return Array.from(atob(detail), (byte) => byte.charCodeAt(0) / 255);
}

const AudioChecksumSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const AudioAnalysisSchema = z.strictObject({
  durationMs: z.number().int().positive().max(MaxAudioDurationMs),
  peaks: z.array(z.number().min(0).max(1)).length(AudioPeakCount),
});

const AudioImportFields = {
  title: TitleSchema,
  role: AudioRoleSchema.optional(),
  idempotencyKey: IdempotencyKeySchema.unwrap(),
};
export const AudioFileImportSchema = AudioAnalysisSchema.extend({
  ...AudioImportFields,
  originalSha256: AudioChecksumSchema,
  localFile: LocalFileDetailsSchema.optional(),
  previewBase64: z.base64().max(321_000),
  // Absent from apps installed before the Sound screen drew fine detail.
  waveformDetail: AudioWaveformDetailSchema.optional(),
});
export const AudioUrlImportSchema = z.strictObject({
  ...AudioImportFields,
  url: WebUrlSchema,
});
export const AudioMimeSchema = z.enum([
  "audio/mpeg",
  "audio/wav",
  "audio/mp4",
  "audio/ogg",
  "audio/flac",
  "audio/webm",
]);
export const AudioAssetManifestSchema = AudioAnalysisSchema.extend({
  playbackSha256: AudioChecksumSchema,
  playbackDurationMs: z.number().int().positive().max(MaxAudioDurationMs),
  mimeType: AudioMimeSchema,
  origin: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("url") }),
    z.strictObject({
      kind: z.literal("file"),
      originalSha256: AudioChecksumSchema,
    }),
  ]),
});
export type AudioAssetManifest = z.infer<typeof AudioAssetManifestSchema>;

export const StillUploadSchema = StillContentSchema.extend({
  title: TitleSchema,
  idempotencyKey: IdempotencyKeySchema.unwrap(),
  topics: TopicsSchema.default([]),
  originalUrl: StillProvenanceUrlSchema.optional(),
  pageUrl: StillProvenanceUrlSchema.optional(),
  altText: TextSchema.max(2000).optional(),
});
export const StillUrlImportSchema = StillUploadSchema.omit({
  originalUrl: true,
}).extend({ url: WebUrlSchema });
export const StillPageCropSchema = StillUploadSchema.extend({
  sourceId: IdSchema,
  crop: StillCropSchema,
});
export const StillCropRequestSchema = StillUploadSchema.omit({
  originalUrl: true,
  pageUrl: true,
}).extend({ crop: StillCropSchema });

export const StillCapturePictureSchema = z.strictObject({
  captureId: IdSchema,
  role: z.enum(["top", "passage"]),
  revisionId: IdSchema,
});
export const StillCaptureCropRequestSchema = StillCropRequestSchema.extend({
  sourceId: IdSchema,
  ...StillCapturePictureSchema.shape,
});

export const StillAssetRoleSchema = z.enum([
  "original",
  "display",
  "thumbnail",
]);
export const StillImageMimeSchema = z.enum([
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
export const StillAssetSchema = z.strictObject({
  versionId: z.string().min(1),
  sha256: Sha256Schema,
  byteCount: z.number().int().positive(),
  mimeType: StillImageMimeSchema,
  width: VersionSchema,
  height: VersionSchema,
});
export const StillAssetManifestSchema = z.strictObject({
  assets: z.strictObject({
    original: StillAssetSchema,
    display: StillAssetSchema,
    thumbnail: StillAssetSchema,
  }),
  provenance: z
    .strictObject({
      kind: z.enum([
        "url",
        "file",
        "page_picture",
        "still_crop",
        "pdf_page_crop",
      ]),
      sourceUrl: StillProvenanceUrlSchema.optional(),
      resolvedUrl: StillProvenanceUrlSchema.optional(),
      pageUrl: StillProvenanceUrlSchema.optional(),
      altText: TextSchema.max(2000).optional(),
      parentItemId: IdSchema.optional(),
      capturePicture: StillCapturePictureSchema.optional(),
      pdfPage: z
        .strictObject({
          page: z.number().int().min(1).max(1000),
          documentSha256: Sha256Schema,
        })
        .optional(),
      crop: StillCropSchema.optional(),
      inputSha256: Sha256Schema,
    })
    .refine(
      (p) =>
        p.kind === "pdf_page_crop"
          ? !!p.pdfPage &&
            !!p.crop &&
            !p.capturePicture &&
            !p.parentItemId &&
            !p.sourceUrl &&
            !p.resolvedUrl &&
            !p.pageUrl
          : !p.pdfPage,
      "PDF crop provenance must name its retained page.",
    ),
});
export type StillUpload = z.infer<typeof StillUploadSchema>;
export type StillContent = z.infer<typeof StillContentSchema>;
export type StillAssetRole = z.infer<typeof StillAssetRoleSchema>;
export type StillAsset = z.infer<typeof StillAssetSchema>;
export type StillAssetManifest = z.infer<typeof StillAssetManifestSchema>;

const ItemFields = {
  sourceId: IdSchema,
  notes: NotesSchema.default(""),
  topics: TopicsSchema.default([]),
};
const ItemCreateFields = {
  ...ItemFields,
  idempotencyKey: IdempotencyKeySchema,
};
const ClipItemSchema = z.strictObject({
  kind: z.literal("clip"),
  content: ClipContentSchema,
});
const QuoteItemSchema = z.strictObject({
  kind: z.literal("quote"),
  content: QuoteContentSchema,
});
const StillItemSchema = z.strictObject({
  kind: z.literal("still"),
  content: StillContentSchema,
});
const AudioItemSchema = z.strictObject({
  kind: z.literal("audio"),
  content: AudioContentSchema,
});

export const CreateItemRequestSchema = z.discriminatedUnion("kind", [
  ClipItemSchema.extend(ItemCreateFields),
  QuoteItemSchema.extend(ItemCreateFields),
  StillItemSchema.extend(ItemCreateFields),
  AudioItemSchema.extend(ItemCreateFields),
]);

const EditItemRequestSchema = z
  .strictObject({
    expectedVersion: VersionSchema,
    notes: NotesSchema.optional(),
    topics: TopicsSchema.optional(),
    content: z
      .union([
        ClipContentSchema,
        QuoteContentSchema,
        StillContentSchema,
        AudioContentSchema,
      ])
      .optional(),
  })
  .refine(
    ({ notes, topics, content }) =>
      notes !== undefined || topics !== undefined || content !== undefined,
    "Provide notes, topics or content to update.",
  );

export const UpdateItemRequestSchema = z.union([
  EditItemRequestSchema,
  z.strictObject({
    expectedVersion: VersionSchema,
    latestDisplayText: DisplayTextSchema,
  }),
]);

/** Hide an item from the default Library view for the whole team, or show it. */
export const SetItemHiddenRequestSchema = z.strictObject({
  hidden: z.boolean(),
  /** A timestamp-only Undo from an older client must prompt a reload. */
  undoHiddenAt: TimestampSchema.optional(),
  undoHideId: IdSchema.optional(),
  /** Opt in to the response that includes the ID of the newly saved hide. */
  includeHideReceipt: z.boolean().optional(),
});

export const DeleteQuoteRequestSchema = z.strictObject({
  expectedVersion: VersionSchema,
});

const ItemReadFields = {
  importProvenance: LibraryImportProvenanceSchema.optional(),
  ...ItemFields,
  notes: NotesSchema,
  topics: TopicsSchema,
  id: IdSchema,
  projectId: IdSchema,
  createdBy: IdSchema,
  version: VersionSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  /** Hidden from the default Library view for the whole team. Optional so payloads from older servers still parse. */
  hidden: z.boolean().optional(),
  /** When the current hide was saved. */
  hiddenAt: TimestampSchema.nullable().optional(),
};

export const LibraryItemSchema = z.discriminatedUnion("kind", [
  ClipItemSchema.extend(ItemReadFields),
  QuoteItemSchema.extend({
    ...ItemReadFields,
    content: QuoteContentSchema.extend({
      latestDisplayText: DisplayTextSchema.optional(),
      pdfTypedPage: z
        .strictObject({
          page: z.number().int().min(1).max(1000),
          label: TextSchema.max(256).nullable(),
        })
        .optional(),
    }),
  }),
  StillItemSchema.extend(ItemReadFields),
  AudioItemSchema.extend(ItemReadFields),
]);

/**
 * A saved web Page as the Library lists it (#808): what its current revision's
 * groups hold. The Page itself, with its regions, is read at `/pages/:pageId`.
 */
const PageEntrySchema = z.strictObject({
  ...ItemReadFields,
  kind: z.literal("page"),
  content: z.strictObject({
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    revisionHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    savedAt: TimestampSchema,
    /** When the picture was confirmed as the whole page. */
    confirmedAt: TimestampSchema,
    /** In the Page's own order. */
    groups: z.array(
      z.strictObject({
        name: z.string().min(1),
        textRegions: z.number().int().nonnegative(),
        boxes: z.number().int().nonnegative(),
      }),
    ),
  }),
});
/** Everything the Library lists. Only a reader that asks for Pages gets them. */
export const LibraryEntrySchema = z.discriminatedUnion("kind", [
  ...LibraryItemSchema.options,
  PageEntrySchema,
]);
export const LibraryEntryKindSchema = z.enum([
  ...ItemKindSchema.options,
  "page",
]);
/** Opt in to Pages. Older apps do not know the kind and must not receive it. */
const IncludePagesSchema = z.literal("true").optional();

export const SetItemHiddenReceiptSchema = z.strictObject({
  item: LibraryEntrySchema,
  hideId: IdSchema.nullable(),
});

/** Exact quote and zero-based page in its current hidden/visible newest-first list. */
export const libraryPageSize = 30;
export const LibraryQuoteLocationSchema = z.strictObject({
  item: LibraryItemSchema.refine((item) => item.kind === "quote"),
  page: z
    .number()
    .int()
    .min(0)
    .max(Math.floor(100_000 / libraryPageSize)),
});
export type LibraryQuoteLocation = z.infer<typeof LibraryQuoteLocationSchema>;

const QueryIntegerSchema = z
  .union([z.number(), z.string().regex(/^\d+$/)])
  .transform(Number);
const ListQueryFields = {
  topic: ClipTagNameSchema.optional(),
  q: TextSchema.trim().min(1).max(500).optional(),
  limit: QueryIntegerSchema.pipe(z.number().int().min(1).max(100)).default(50),
  offset: QueryIntegerSchema.pipe(z.number().int().min(0).max(100_000)).default(
    0,
  ),
};

export const YouTubeSourceLookupQuerySchema = z.strictObject({
  videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/u),
});

export const SourceListQuerySchema = z.strictObject({
  /** The distinct sources of a Library page and its open detail. */
  ids: z
    .string()
    .max(37 * (libraryPageSize + 1))
    .transform((value) => value.split(","))
    .pipe(
      z
        .array(IdSchema)
        .min(1)
        .max(libraryPageSize + 1),
    )
    .optional(),
  ...ListQueryFields,
  keywordId: IdSchema.optional(),
  kind: SourceKindSchema.optional(),
  /** The type of an offline source, such as a book. */
  subtype: OfflineSubtypeSchema.optional(),
  sort: z.literal("recent").optional(),
  /** Leave hidden sources out, or list only them. Omitted: list both. */
  hidden: z.enum(["exclude", "only"]).optional(),
  includeLoggedCounts: z.literal("true").optional(),
});

/** Opt-in, current-only keyword projection. The legacy singular keywordId
 * query intentionally keeps its historical-scan behavior. POST keeps the
 * bounded set of selected IDs out of the native bridge's URL limit. */
const SourceKeywordCountSchema = z.number().int().nonnegative();
const DistinctKeywordIdsSchema = z
  .array(IdSchema)
  .max(200)
  .refine(
    (ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length,
    "Selected keyword IDs must be distinct.",
  )
  .transform((ids) => ids.map((id) => id.toLowerCase()));

export const SourceKeywordHitsQuerySchema = z.strictObject({
  ...ListQueryFields,
  kind: SourceKindSchema.optional(),
  subtype: OfflineSubtypeSchema.optional(),
  hidden: z.enum(["exclude", "only"]).default("exclude"),
  selectedKeywordIds: DistinctKeywordIdsSchema.default([]),
  sort: z.enum(["date", "title", "hits"]).default("date"),
  direction: z.enum(["asc", "desc"]).default("desc"),
});
export type SourceKeywordHitsQuery = z.infer<
  typeof SourceKeywordHitsQuerySchema
>;

const SourceKeywordCountEntrySchema = z.strictObject({
  keywordId: IdSchema,
  occurrenceCount: SourceKeywordCountSchema.positive(),
});
const SourceKeywordTotalSchema = z.strictObject({
  keywordId: IdSchema,
  label: TextSchema.min(1).max(120),
  occurrenceCount: SourceKeywordCountSchema,
  sourceCount: SourceKeywordCountSchema,
});
export const SourceKeywordContentIdentitySchema = z.union([
  z.strictObject({
    kind: z.literal("video"),
    transcriptVersionId: IdSchema,
    scanId: IdSchema,
  }),
  z.strictObject({
    kind: z.enum(["web_page", "saved_page", "pdf", "audio", "local_video"]),
    contentKey: z.string().regex(/^[a-f0-9]{64}$/),
    matcherVersion: z.number().int().positive(),
  }),
]);
const CompleteSourceKeywordHitsSchema = z
  .strictObject({
    state: z.literal("complete"),
    total: SourceKeywordCountSchema,
    counts: z.array(SourceKeywordCountEntrySchema).max(200),
    identity: SourceKeywordContentIdentitySchema,
  })
  .refine(
    ({ counts, total }) =>
      new Set(counts.map(({ keywordId }) => keywordId.toLowerCase())).size ===
        counts.length &&
      counts.reduce((sum, count) => sum + count.occurrenceCount, 0) === total,
    "Completed hit totals must agree with their distinct sparse counts.",
  );
const IncompleteSourceKeywordHitsSchema = z.strictObject({
  state: z.enum(["pending", "no_text", "no_speech", "error"]),
  total: z.null(),
  counts: z.tuple([]),
  identity: z.null(),
});
export const SourceKeywordHitsSchema = z.union([
  CompleteSourceKeywordHitsSchema,
  IncompleteSourceKeywordHitsSchema,
]);
export type SourceKeywordHits = z.infer<typeof SourceKeywordHitsSchema>;

const SourceKeywordRowRevisionSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const SourceKeywordHitsReadRequestSchema =
  SourceKeywordHitsQuerySchema.extend({
    known: z.array(SourceKeywordRowRevisionSchema).max(100).optional(),
  });
const SourceKeywordHitRowSchema = z.strictObject({
  source: LibrarySourceSchema,
  hits: SourceKeywordHitsSchema,
});
const SourceKeywordHitsPageFields = {
  projectId: IdSchema,
  keywordSetVersion: VersionSchema,
  query: SourceKeywordHitsQuerySchema,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  visibleSourceCount: SourceKeywordCountSchema,
  visiblePendingSourceCount: SourceKeywordCountSchema,
  visibleErrorSourceCount: SourceKeywordCountSchema,
  matchedSourceCount: SourceKeywordCountSchema,
  totals: z.array(SourceKeywordTotalSchema).max(200),
};
export const SourceKeywordHitsDeltaSchema = z.strictObject({
  ...SourceKeywordHitsPageFields,
  rows: z
    .array(
      z.strictObject({
        id: IdSchema,
        revision: SourceKeywordRowRevisionSchema,
        row: SourceKeywordHitRowSchema.optional(),
      }),
    )
    .max(100),
});
const SourceKeywordHitsPageShape = z.strictObject({
  ...SourceKeywordHitsPageFields,
  rows: z.array(SourceKeywordHitRowSchema).max(100),
});
/** Whether already parsed parts of a page belong together. */
export function sourceKeywordPageAgrees(
  page: z.infer<typeof SourceKeywordHitsPageShape>,
): boolean {
  const enabled = new Set(
    page.totals.map(({ keywordId }) => keywordId.toLowerCase()),
  );
  const selected = new Set(
    page.query.selectedKeywordIds.map((id) => id.toLowerCase()),
  );
  return (
    enabled.size === page.totals.length &&
    page.visiblePendingSourceCount + page.visibleErrorSourceCount <=
      page.visibleSourceCount &&
    page.totals.every(
      (total) =>
        total.sourceCount <= page.visibleSourceCount &&
        total.sourceCount <= total.occurrenceCount &&
        (total.sourceCount === 0) === (total.occurrenceCount === 0),
    ) &&
    (page.query.hidden === "only" ||
      page.matchedSourceCount <= page.visibleSourceCount) &&
    page.rows.length ===
      Math.max(
        0,
        Math.min(page.query.limit, page.matchedSourceCount - page.query.offset),
      ) &&
    new Set(page.rows.map(({ source }) => source.id.toLowerCase())).size ===
      page.rows.length &&
    page.rows.every(
      ({ source, hits }) =>
        source.projectId === page.projectId &&
        source.hidden === (page.query.hidden === "only") &&
        (hits.state !== "complete" ||
          (hits.identity.kind === "video"
            ? source.kind === "youtube" || source.kind === "provider_video"
            : hits.identity.kind === "saved_page"
              ? source.kind === "web_page"
              : hits.identity.kind === source.kind)) &&
        hits.counts.every(
          ({ keywordId }) =>
            enabled.has(keywordId.toLowerCase()) &&
            (!selected.size || selected.has(keywordId.toLowerCase())),
        ) &&
        (!selected.size || (hits.state === "complete" && hits.total > 0)),
    )
  );
}
export const SourceKeywordHitsPageSchema = SourceKeywordHitsPageShape.refine(
  sourceKeywordPageAgrees,
  "Keyword hit page does not agree with its project, selection or totals.",
);
export type SourceKeywordHitsPage = z.infer<typeof SourceKeywordHitsPageSchema>;

export const ClipExportStatusSchema = z.enum([
  "not_requested",
  "queued",
  "processing",
  "complete",
  "failed",
  "canceled",
]);

export const LibrarySortSchema = z.enum(["new", "old", "src"]);
export type LibrarySort = z.infer<typeof LibrarySortSchema>;

export const ItemListQuerySchema = z.strictObject({
  ...ListQueryFields,
  kind: ItemKindSchema.optional(),
  sort: LibrarySortSchema.optional(),
  updatedSince: TimestampSchema.optional(),
  logger: IdSchema.optional(),
  sourceId: IdSchema.optional(),
  /** Only legacy clip candidates with this actual export status qualify. */
  exportStatus: ClipExportStatusSchema.optional(),
  /** Leave hidden items out, or list only them. Omitted: list both. */
  hidden: z.enum(["exclude", "only"]).optional(),
});

/** Cross-project Library search is scoped to the signed-in person's memberships. */
export const ResearchSearchQuerySchema = z.strictObject({
  q: ListQueryFields.q,
  projectId: IdSchema.optional(),
  kind: ItemKindSchema.optional(),
  limit: ListQueryFields.limit,
  offset: ListQueryFields.offset,
});
export type ResearchSearchQuery = z.infer<typeof ResearchSearchQuerySchema>;

export const ResearchSearchResultSchema = z.strictObject({
  project: z.strictObject({ id: IdSchema, name: z.string().min(1).max(160) }),
  item: LibraryItemSchema,
  source: LibrarySourceSchema,
});
export const ResearchSearchPageSchema = z.strictObject({
  results: z.array(ResearchSearchResultSchema).max(100),
  hasMore: z.boolean(),
});
export type ResearchSearchPage = z.infer<typeof ResearchSearchPageSchema>;

/** Separate destination-scoped dialog read; the general search stays unchanged. */
export const DialogImportSearchQuerySchema = ResearchSearchQuerySchema.omit({
  projectId: true,
}).extend({
  originProjectId: IdSchema.optional(),
  logger: IdSchema.optional(),
  sort: z.enum(["new", "old", "src", "proj"]).default("new"),
  loggerOffset: ListQueryFields.offset,
});
export type DialogImportSearchQuery = z.infer<
  typeof DialogImportSearchQuerySchema
>;

export const DialogImportProjectSchema =
  ResearchSearchResultSchema.shape.project.extend({
    role: ProjectRoleSchema,
  });
export const DialogImportLoggerSchema = z.strictObject({
  id: IdSchema,
  name: z.string().min(1).max(160),
});
export const DialogImportSearchResultSchema = ResearchSearchResultSchema.extend(
  {
    project: DialogImportProjectSchema,
    loggerName: DialogImportLoggerSchema.shape.name,
    copyStatus: LibraryImportCopyStatusSchema,
    canImport: z.boolean(),
  },
);
export const DialogImportSearchPageSchema = z.strictObject({
  targetProjectId: IdSchema,
  targetRole: ProjectRoleSchema,
  projects: z.array(DialogImportProjectSchema),
  loggers: z.array(DialogImportLoggerSchema).max(100),
  hasMoreLoggers: z.boolean(),
  results: z.array(DialogImportSearchResultSchema).max(100),
  hasMore: z.boolean(),
});
export type DialogImportSearchPage = z.infer<
  typeof DialogImportSearchPageSchema
>;

/** The Library's own list, which can include saved Pages (#808). */
export const LibraryEntryQuerySchema = ItemListQuerySchema.extend({
  kind: LibraryEntryKindSchema.optional(),
  includePages: IncludePagesSchema,
});
export const ItemCountQuerySchema = z.strictObject({
  includePages: IncludePagesSchema,
});

export const LibrarySeenResponseSchema = z.strictObject({
  previousSeenAt: TimestampSchema.nullable(),
  seenAt: TimestampSchema,
});

/** Revisions for up to one display page. An empty string requests the initial page. */
export const CatalogRevisionSchema = z.string().regex(/^[0-9a-f]{32}$/u);
export const CatalogKnownRowsSchema = z
  .string()
  .max(3300)
  .transform((value) => (value ? value.split(".") : []))
  .pipe(z.array(CatalogRevisionSchema).max(100));
export type CatalogKnownRows = z.output<typeof CatalogKnownRowsSchema>;

/** Complete, body-free catalog identity reads. No offset cursor: one SQL
 * statement observes ordering, removals and hide state together. */
export const SourceSnapshotRowSchema = z.strictObject({
  id: IdSchema,
  projectId: IdSchema,
  version: VersionSchema,
  addedBy: IdSchema.nullable(),
  addedAt: TimestampSchema.nullable(),
  hidden: z.boolean(),
});
export const ItemSnapshotRowSchema = z.strictObject({
  id: IdSchema,
  projectId: IdSchema,
  sourceId: IdSchema,
  version: VersionSchema,
  createdBy: IdSchema,
  createdAt: TimestampSchema,
  hidden: z.boolean(),
});
export const ItemSnapshotQuerySchema = LibraryEntryQuerySchema.omit({
  limit: true,
  offset: true,
});
export type ItemSnapshotQuery = z.infer<typeof ItemSnapshotQuerySchema>;

export type SourceIdentityV1 = z.infer<typeof SourceIdentityV1Schema>;
export type SourceKind = z.infer<typeof SourceKindSchema>;
export type ItemKind = z.infer<typeof ItemKindSchema>;
export type CreateSourceRequest = z.infer<typeof CreateSourceRequestSchema>;
export type UpdateSourceRequest = z.infer<typeof UpdateSourceRequestSchema>;
export type LibrarySource = z.infer<typeof LibrarySourceSchema>;
export type CreateItemRequest = z.infer<typeof CreateItemRequestSchema>;
export type UpdateItemRequest = z.infer<typeof UpdateItemRequestSchema>;
export type SetItemHiddenRequest = z.infer<typeof SetItemHiddenRequestSchema>;
export type LibraryItem = z.infer<typeof LibraryItemSchema>;
export type LibraryEntry = z.infer<typeof LibraryEntrySchema>;
export type LibraryPageEntry = Extract<LibraryEntry, { kind: "page" }>;
export type LibraryEntryQuery = z.infer<typeof LibraryEntryQuerySchema>;
export type SourceListQuery = z.infer<typeof SourceListQuerySchema>;
export type ItemListQuery = z.infer<typeof ItemListQuerySchema>;

// A browser capture supplies the rendered article and image bytes. Its URLs
// identify provenance and are never instructions to fetch the signed-in page.
const CaptureUrl = StillProvenanceUrlSchema;
const captureAction = { requestId: IdSchema, url: CaptureUrl };
const encodedBytes = (max: number) =>
  z
    .string()
    .min(4)
    .max(4 * Math.ceil(max / 3))
    .pipe(z.base64());
const CapturePicture = z
  .strictObject({
    data: encodedBytes(8 * 1024 * 1024),
    width: z.int().min(1).max(16384),
    height: z.int().min(1).max(16384),
  })
  .refine(
    ({ width, height }) => width * height <= 25_000_000,
    "Picture exceeds pixel limit.",
  );
const webCapture = {
  ...captureAction,
  repairCaptureId: IdSchema.optional(),
  metadata: z
    .strictObject({ ...WebPageMetadataFields, url: CaptureUrl })
    .partial(),
  articleText: ExcerptSchema.optional(),
  top: CapturePicture.optional(),
  passage: CapturePicture.optional(),
};
const PageCapture = z.strictObject({
  kind: z.literal("page"),
  ...webCapture,
  topics: TopicsSchema.optional(),
  notes: NotesSchema.optional(),
});

// A post-save edit is bound to an existing capture, not a new capture.
export const CaptureAnnotationSchema = z.strictObject({
  topics: TopicsSchema.optional(),
  note: z
    .strictObject({
      expected: NotesSchema,
      value: NotesSchema,
    })
    .optional(),
});
export type CaptureAnnotation = z.infer<typeof CaptureAnnotationSchema>;
const QuoteCapture = z
  .strictObject({
    kind: z.literal("quote"),
    ...webCapture,
    quote: QuoteContentSchema.pick({
      text: true,
      speaker: true,
      speakerTitle: true,
      surroundingWords: true,
      highlight: true,
    }),
    topics: TopicsSchema.default([]),
    notes: NotesSchema.default(""),
  })
  .refine(
    (capture) => !capture.quote.highlight || capture.passage,
    "A highlight requires its passage picture.",
  );
const AudioCapture = z.strictObject({
  kind: z.literal("audio"),
  ...captureAction,
  pageUrl: CaptureUrl,
  title: TitleSchema.optional(),
  topics: TopicsSchema.optional(),
});
export const ExtensionCaptureRequestSchema = z.discriminatedUnion("kind", [
  PageCapture,
  QuoteCapture,
  AudioCapture,
]);
export type ExtensionCaptureRequest = z.infer<
  typeof ExtensionCaptureRequestSchema
>;

export const SourceDispositionSchema = z.enum(["created", "reused"]);
export type SourceDisposition = z.infer<typeof SourceDispositionSchema>;

export const YouTubeCaptureDetailsSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("general"),
    topics: TopicsSchema.optional(),
    reason: TextSchema.trim().max(200).optional(),
    expectedReasonVersion: z.int().nonnegative().optional(),
  }),
  z
    .strictObject({
      kind: z.literal("author-reason"),
      topics: TopicsSchema.optional(),
      reason: TextSchema.trim().max(200).optional(),
      expectedReasonVersion: z.int().nonnegative().optional(),
    })
    .refine(
      (value) =>
        value.reason === undefined || value.expectedReasonVersion !== undefined,
      "A Why edit requires its version.",
    ),
  z.strictObject({
    kind: z.literal("moment"),
    topics: TopicsSchema.optional(),
    timecodeMs: z.int().nonnegative(),
    note: TextSchema.trim().max(2000).default(""),
  }),
]);
export type YouTubeCaptureDetails = z.infer<typeof YouTubeCaptureDetailsSchema>;

export const SourceReasonSchema = z.strictObject({
  text: TextSchema.min(1).max(200),
  updatedBy: IdSchema,
  updatedByName: z.string(),
  updatedAt: TimestampSchema,
});
export type SourceReason = z.infer<typeof SourceReasonSchema>;
export type YouTubeSourceReason = SourceReason;

export const UpdateSourceReasonRequestSchema = z.strictObject({
  reason: TextSchema.trim().max(200),
  expectedReasonVersion: z.int().nonnegative(),
});
export type UpdateSourceReasonRequest = z.infer<
  typeof UpdateSourceReasonRequestSchema
>;

export const SourceReasonResponseSchema = z.strictObject({
  projectId: IdSchema,
  sourceId: IdSchema,
  reasonVersion: z.int().nonnegative(),
  reason: SourceReasonSchema.nullable(),
});
export type SourceReasonResponse = z.infer<typeof SourceReasonResponseSchema>;

export const YouTubeSourceDetailsSchema = z.strictObject({
  sourceId: IdSchema,
  url: WebUrlSchema,
  title: z.string(),
  reason: SourceReasonSchema.nullable(),
  contributorReasons: z
    .array(
      z.strictObject({
        text: TextSchema.min(1).max(200),
        authorId: IdSchema,
        authorName: z.string(),
        version: z.int().positive(),
        updatedAt: TimestampSchema,
      }),
    )
    .optional(),
  moments: z.array(
    z.strictObject({
      id: IdSchema,
      timecodeMs: z.int().nonnegative(),
      note: TextSchema.min(1).max(2000).nullable(),
      topics: TopicsSchema.optional(),
      authorId: IdSchema,
      authorName: z.string(),
      createdAt: TimestampSchema,
    }),
  ),
});
export type YouTubeSourceDetails = z.infer<typeof YouTubeSourceDetailsSchema>;

export const ExtensionDraftSchema = z.discriminatedUnion("kind", [
  PageCapture,
  QuoteCapture,
  AudioCapture,
  z.strictObject({
    kind: z.literal("still"),
    ...captureAction,
    pageUrl: CaptureUrl,
    title: TitleSchema,
    altText: TextSchema.max(2000).optional(),
    credit: BibliographyFields.credit.shape.value.optional(),
    topics: TopicsSchema.optional(),
    data: encodedBytes(20 * 1024 * 1024),
    mimeType: StillImageMimeSchema,
  }),
  z
    .strictObject({
      kind: z.literal("youtube"),
      ...captureAction,
      timecodeMs: z.int().nonnegative().optional(),
      comment: TextSchema.trim().max(2000).optional(),
      youtubeDetails: YouTubeCaptureDetailsSchema.optional(),
    })
    .refine(
      (capture) =>
        !capture.youtubeDetails ||
        (capture.comment === undefined && capture.timecodeMs === undefined),
      "A YouTube source save cannot also include a legacy comment.",
    ),
]);
export type ExtensionDraft = z.infer<typeof ExtensionDraftSchema>;

export const SourceDiscussionIdsSchema = z.array(IdSchema).min(1).max(30);
export const SourceDiscussionReadSchema = z.array(IdSchema).min(1).max(50);
export const CreateSourceDiscussionCommentSchema = z.strictObject({
  id: IdSchema,
  body: TextSchema.trim().min(1).max(2000),
});
export type CreateSourceDiscussionComment = z.infer<
  typeof CreateSourceDiscussionCommentSchema
>;

export const SourceDiscussionCountSchema = z.strictObject({
  total: z.number().int().nonnegative(),
  unread: z.number().int().nonnegative(),
});
export const SourceDiscussionCommentSchema = z.strictObject({
  id: IdSchema,
  authorName: z.string(),
  body: z.string(),
  createdAt: TimestampSchema,
  unread: z.boolean(),
});
export const SourceDiscussionPageSchema = z.strictObject({
  comments: SourceDiscussionCommentSchema.array(),
  canReply: z.boolean(),
  more: z.boolean(),
});
