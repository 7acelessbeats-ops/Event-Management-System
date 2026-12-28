// Browser bundle for the wallet prototype: QR drawing + the same rotating-code logic the scanner checks.
import QRCode from "qrcode";
export {
  rotatingPayload,
  qrSecondsLeft,
  DEFAULT_QR_PERIOD_SEC,
} from "../../../../packages/shared/src/rotating-qr";
export { QRCode };
