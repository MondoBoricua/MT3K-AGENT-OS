import qrcode from "qrcode-generator";

export function pairingQr(link: string) {
  const qr = qrcode(0, "M");
  qr.addData(link);
  qr.make();
  const size = qr.getModuleCount();
  const modules: string[] = [];
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (qr.isDark(row, col)) modules.push(`M${col + 4} ${row + 4}h1v1h-1z`);
    }
  }
  return { size: size + 8, path: modules.join("") };
}
