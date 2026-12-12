export function prepareReadingImagesForPrint() {
  const images = new Set<HTMLImageElement>();
  const beforePrint = () => {
    for (const image of document.querySelectorAll<HTMLImageElement>("main.reading-column .longread img[loading=lazy]")) {
      images.add(image);
      image.loading = "eager";
    }
  };
  const afterPrint = () => {
    for (const image of images) image.loading = "lazy";
    images.clear();
  };
  window.addEventListener("beforeprint", beforePrint);
  window.addEventListener("afterprint", afterPrint);
  return () => {
    afterPrint();
    window.removeEventListener("beforeprint", beforePrint);
    window.removeEventListener("afterprint", afterPrint);
  };
}
