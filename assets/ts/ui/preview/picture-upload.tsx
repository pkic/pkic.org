import { HeadshotDialogTemplates } from "../../site/HeadshotDialogTemplates";
import { useState } from "preact/hooks";
import type { PreviewSection } from "./PreviewShell";
import { EventHeroImageField } from "../../member-flows/portal/sections/events/detail/settings/EventHeroImageField";
import { useContractForm } from "../../hooks/useContractForm";
import { eventHeroImageFormSchema } from "../../../shared/schemas/event-hero-image";
import { HeadshotTile } from "../../shared/headshot/HeadshotTile";
import { Toast } from "../Toast";

function PictureUploadSpecimen() {
  const [file, setFile] = useState<File | null>(null);
  const [image, setImage] = useState("");
  const [headshot, setHeadshot] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ message: string; type: "success" | "error" } | null>(null);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const form = useContractForm(eventHeroImageFormSchema, {
    expectedUpdatedAt: "2026-11-04T00:00:00.000Z",
    file,
    dimensions,
  });
  return (
    <div class="pk-stack" {...form.handlers}>
      <HeadshotDialogTemplates />
      <HeadshotTile
        name="Alex Morgan"
        imageUrl={headshot}
        canChange
        consent="own"
        self
        endpoint={{ upload: async (blob) => URL.createObjectURL(blob), remove: async () => {} }}
        onChanged={setHeadshot}
        notify={(message, type) => setNotice({ message, type })}
      />
      {notice && <Toast message={notice.message} tone={notice.type === "error" ? "danger" : "ok"} />}
      <EventHeroImageField
        file={file}
        image={image}
        onFileChange={(next) => {
          setFile(next);
          setDimensions(null);
        }}
        onImageChange={setImage}
        onDimensions={setDimensions}
        fieldFor={form.of}
      />
    </div>
  );
}

export const pictureUploadSection: PreviewSection = {
  id: "picture-upload",
  title: "Picture uploads",
  note: "Click the picture to choose a replacement. Event artwork is selected as a draft and saved with its form.",
  render: () => <PictureUploadSpecimen />,
};
