import { ChangeDetectorRef, Component, OnDestroy, OnInit, PLATFORM_ID, inject } from '@angular/core';
import { CommonModule, isPlatformBrowser } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { toast } from 'ngx-sonner';
import { MeterCropResult, MeterCropperComponent } from '../meter-cropper/meter-cropper';
import { MeterReadingService } from '../../services/meter-reading.service';
import { UnassignedService } from '../../services/unassigned.service';
import { MemberService } from '../../../member/services/member.service';
import { AuthService } from '../../../auth/services/auth.service';
import { extractErrorCode, extractErrorMessage } from '../../../auth/services/auth-error';
import { BillPrintService } from '../../services/bill-print.service';
import {
  LatLng,
  SIDE_FLOOR_M,
  SideLabel,
  distanceMeters,
  isFarFrom,
  medianCoords,
  pickNearest,
  sideFloorFor,
  sideOf,
  toCoords
} from '../../services/geo';
import { logAmbiguousMatch, logCoordsMismatch } from '../../services/coords-log';
import { parseCaptureDate, readPhotoMetadata } from '../../services/exif';
import { suggestBillingMonth } from '../../services/billing-cycle';
import { photoDataUrl } from '../../services/photo-file';
import { Village, VillageService } from '../../../village/services/village.service';
import { StoredQueue, StoredRow, clearQueue, loadQueue, saveQueue } from '../../services/batch-queue.store';
import { DeviceLocationComponent } from '../device-location/device-location';
import { PHOTO_COORDS_HINT } from '../../services/photo-coords-help';
import {
  CAPTURE_TIPS,
  OCR_ACCURACY_BY_CONFIDENCE,
  OCR_CONFIDENCE_PERCENT
} from '../../../../core/measurement.constants';

/**
 * สถานะของแต่ละแถว — แยก "อ่านไม่ผ่าน" กับ "ออกบิลไม่ผ่าน" ออกจากกัน
 * ถ้ารวมเป็นอันเดียว การสั่งอ่านใหม่จะไปล้างเลขของแถวที่คนเพิ่งนั่งแก้เองทิ้ง
 */
type RowStatus =
  | 'pending'
  | 'ready'
  | 'saving'
  | 'saved'
  | 'read_failed'
  | 'save_failed'
  /** กู้คิวมาแล้วค้างอยู่ตอนกำลังออกบิล — ไม่มีทางรู้ว่าไปถึงหลังบ้านหรือยัง */
  | 'unknown';

/** บ้านที่หลังบ้านเสนอมาสำหรับรูปใบหนึ่ง */
interface Candidate {
  members_id: number;
  house_no: string;
  name: string;
  previous_unit: number;
  usage_unit: number;
  average_usage: number | null;
  already_billed: boolean;
  score: number;
  distance_m: number | null;
  /**
   * การกระจายของพิกัดที่เคยไปจดบ้านหลังนี้ (MAD เป็นเมตร) — null = ประวัติยังไม่ถึง 3 ครั้ง
   * คือ "ความแม่นจริงของบ้านหลังนี้" ที่วัดมาจากข้อมูลของบ้านหลังนั้นเอง ไม่ใช่ค่ากลางทั้งระบบ
   */
  spread_m: number | null;
}

/**
 * ด่านของหลังบ้านที่ "คนดูแล้วยืนยันได้" — ตีกลับมาพร้อมรหัส แล้วขึ้นปุ่มให้กดยืนยันในแถว
 *
 * ทุกด่านที่ไม่อยู่ในตารางนี้ (รูปถูกใช้ไปแล้ว · บิลจ่ายเงินแล้ว · มีบิลของรอบถัดไปแล้ว)
 * ตั้งใจไม่มีปุ่มให้กด — เป็นเรื่องที่ต้องไปแก้ที่ต้นทาง ไม่ใช่กดข้ามแล้วออกบิลทับ
 *
 * `legacy` คือทางถอยไว้อ่านจากข้อความ ระหว่างที่หลังบ้านยังส่งรหัสมาไม่ครบทุกด่าน
 * ใช้ต่อเมื่อ **ไม่มีรหัสติดมาเลย** เท่านั้น ใบที่มีรหัสแล้วต้องตัดสินจากรหัสอย่างเดียว
 * ไม่งั้นข้อความของด่านที่ห้ามข้ามอาจไปเข้าเงื่อนไขของด่านที่มีปุ่ม แล้วได้ปุ่มข้ามมาฟรี ๆ
 * ลบ legacy ทิ้งได้เมื่อหลังบ้านส่งรหัสครบแล้ว
 */
interface ConfirmStep {
  code: string;
  legacy: RegExp | null;
  /** ธงใน ScanRow ที่จะถูกตั้งเป็น true เมื่อคนกดยืนยัน */
  flag: 'confirmHighUsage' | 'confirmDigitChange' | 'confirmLowConfidence' | 'confirmDuplicateLocation' | 'confirmStalePhoto';
  label: string;
}

const CONFIRM_STEPS: readonly ConfirmStep[] = [
  {
    code: 'HIGH_USAGE',
    legacy: /หน่วย/,
    flag: 'confirmHighUsage',
    label: 'ตรวจแล้ว เลขถูกต้อง — ให้ออกบิลรอบหน้า'
  },
  {
    code: 'DIGIT_CHANGE',
    legacy: /หลัก/,
    flag: 'confirmDigitChange',
    label: 'เทียบกับหน้าปัดแล้ว จำนวนหลักถูกต้อง — ให้ออกบิลรอบหน้า'
  },
  {
    code: 'LOW_CONFIDENCE',
    // หลังบ้านส่งรหัสของด่านนี้มาแล้ว จึงไม่ต้องเดาจากข้อความ
    legacy: null,
    flag: 'confirmLowConfidence',
    label: 'เทียบกับภาพแล้ว เลขถูกต้อง — ให้ออกบิลรอบหน้า'
  },
  {
    code: 'DUPLICATE_LOCATION',
    legacy: /เป๊ะทุกทศนิยม/,
    flag: 'confirmDuplicateLocation',
    label: 'ยืนยันว่าถ่ายใหม่จริง — ให้ออกบิลรอบหน้า'
  },
  {
    code: 'STALE_PHOTO',
    legacy: /ไม่ใช่เลขของรอบนี้/,
    flag: 'confirmStalePhoto',
    label: 'ยืนยันว่าใช้ภาพถูกใบ — ให้ออกบิลรอบหน้า'
  }
];

/** บ้านหนึ่งหลังที่ยกมาให้กดเลือกในแถว พร้อมเหตุผลว่าทำไมกดไม่ได้ (ถ้ากดไม่ได้) */
interface NearbyChoice {
  member: any;
  meters: number;
  /**
   * เลขมิเตอร์เดือนที่แล้วของบ้านหลังนี้ — หลักฐานที่แยกบ้านออกจากกันได้จริง
   *
   * มาได้สองทาง: จาก `row.candidates` ที่หลังบ้านส่งมาพร้อมผลอ่านเลข (ได้ฟรี ไม่ต้องยิงเพิ่ม)
   * หรือจาก loadNearbyPreviousUnits สำหรับแถวที่ไม่มีรูปแล้วและยังไม่เคยผ่านหลังบ้าน
   * null = ยังไม่ได้ค่า หรือหลังบ้านไม่มีให้
   */
  previousUnit: number | null;
  /** หน่วยที่บ้านหลังนี้เคยใช้ต่อรอบ — ไว้บอกว่าเลขที่กรอกอยู่ให้ผลเข้าเค้าไหม */
  averageUsage: number | null;
  /**
   * เลขที่อ่านได้เข้ากับบ้านหลังนี้ไหม ตามที่หลังบ้านคัดมาแล้ว (ดู rankCandidates)
   * — true = อยู่ในตัวเลือกที่ผ่านทั้งด่าน "ไม่เดินถอยหลัง" และ "หน่วยไม่พุ่ง"
   * — false = ตกด่านไปแล้ว กดได้อยู่แต่ต้องติดป้ายเตือน
   * — null = ยังไม่ได้อ่านเลข (ไม่มี candidates) ยังไม่มีอะไรให้ตัดสิน
   *
   * ⚠️ ค่านี้คิดจากเลขที่ AI อ่านมา ถ้าคนแก้เลขเองทีหลังมันจะเก่า — ด่านที่ต้องเชื่อถือได้
   *    จึงคิดสดจาก previousUnit เทียบเลขในช่อง (ดู nearbyMeterNote) ไม่ใช่อ่านธงนี้อย่างเดียว
   */
  meterFits: boolean | null;
  /** คะแนนความเข้าเค้าจากหลังบ้าน — ใช้เรียงปุ่มเท่านั้น ไม่ได้เอาไปตัดสินอะไร */
  score: number | null;
  /** ความแม่นของพิกัดบ้านหลังนี้ (MAD) — ตัวคิดว่าป้ายซ้าย/ขวาของคู่นี้เชื่อได้ไหม */
  spreadM: number | null;
  /**
   * หลังนี้วางตัวอยู่ทางไหนของหลังอ้างอิง ตามหมุดที่ลงทะเบียนไว้ (null = ไม่มีพิกัดให้เทียบ)
   *
   * ตอบทุกครั้งที่หมุดสองอันไม่ทับกันสนิท — แต่ **ต้องอ่านคู่กับ `sideCertain` เสมอ**
   * เพราะคำตอบตอนหมุดใกล้กันเกินเกณฑ์ เป็นการเดาจากพิกัดที่แกว่ง ไม่ใช่ตำแหน่งจริงบนพื้น
   */
  sideLabel: SideLabel | null;
  /** บ้านที่ sideLabel เอาไปเทียบด้วย — ต้องโชว์คู่กันเสมอ "ซ้าย" เฉย ๆ ไม่มีความหมาย */
  sideRef: string | null;
  /**
   * `sideLabel` ผ่านเกณฑ์ระยะของคู่นี้ไหม (`sideFloorFor`) — false = เดาจากพิกัด
   *
   * ⚠️ จอต้องเขียนสองอย่างนี้ต่างกัน ป้ายที่เดามาแต่เขียนเหมือนของจริง แย่กว่าไม่ขึ้นเลย
   */
  sideCertain: boolean;
  /**
   * แถวอื่นในกองเลือกบ้านหลังนี้ไปแล้ว — 1 บ้านมีบิลได้รอบละใบเดียว (ดู isDuplicate)
   * เก็บลำดับรูปไว้ด้วย เพื่อให้คนไล่ขึ้นไปดูได้ว่ารูปไหนไปทับ ถ้าเห็นว่ารูปนั้นเลือกผิด
   */
  takenBySeq: number | null;
}

/**
 * รหัสประจำการจดหนึ่งครั้ง — ใช้กันบิลซ้ำเวลายิงซ้ำ
 *
 * `crypto.randomUUID` ไม่มีในทุกที่ (เบราว์เซอร์เก่า / หน้าที่เปิดผ่าน http ที่ไม่ใช่
 * localhost ซึ่งไม่ใช่ secure context) จึงต้องมีทางถอย — รหัสที่สุ่มเองก็ทำหน้าที่
 * เดียวกันได้ครบ เพราะมันแค่ต้องไม่ซ้ำกับของแถวอื่น ไม่ได้ต้องปลอดภัยเชิงรหัสลับ
 */
function newClientUuid(): string {
  const uuid = (globalThis.crypto as Crypto | undefined)?.randomUUID;
  if (typeof uuid === 'function') return uuid.call(globalThis.crypto);
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
}

interface ScanRow {
  seq: number;
  /**
   * รหัสประจำการจดของแถวนี้ สร้าง**ตอนแถวเกิด** ไม่ใช่ตอนจะยิง
   *
   * หลังบ้านใช้กันบิลซ้ำ: ยิงซ้ำด้วยรหัสเดิมจะได้บิลใบเดิมกลับมา (200) ไม่ใช่บิลใบที่สอง
   * ซึ่งเป็นสิ่งที่ต้องมีเมื่อเน็ตหลุดตอนกำลังยิง — สถานะ 'unknown' ของแถวที่ค้าง
   * แปลว่า "ไม่รู้ว่าออกไปแล้วหรือยัง" และคนจะกดออกบิลซ้ำเสมอ
   *
   * ⚠️ ต้องติดไปกับแถวข้ามการกู้คิวด้วย ถ้าสร้างใหม่ตอนกู้ = กันอะไรไม่ได้เลย
   */
  clientUuid: string;
  /** null = แถวที่กู้มาจากคิวเก่า ตัวรูปไม่ได้ถูกเก็บไว้ */
  file: File | null;
  fileKey: string;
  fileName: string;
  previewUrl: string | null;
  brokenImage: boolean;

  capturedAt: Date | null;
  latitude: number | null;
  longitude: number | null;
  /**
   * รูปย่อพร้อมส่ง (data URL) — เตรียมไว้ตั้งแต่ตอนเลือกไฟล์ เพราะถ้าไปแปลงตอนกดออกบิล
   * คิวจะสะดุดทีละใบ และห้ามเก็บลง localStorage เด็ดขาด (ก้อนใหญ่จนเต็มโควตา)
   */
  photoData: string | null;

  memberId: number | null;
  /** ระบบเสนอให้ หรือคนเลือกเอง — ต้องแยกให้ออกเวลาไล่ตรวจ */
  matchedBy: 'system' | 'manual' | 'none';
  /**
   * บ้านหลังนี้ได้มาจากพิกัดในรูป (ไม่ใช่จากเลขมิเตอร์หรือคนเลือก)
   * ต้องรู้ เพราะห้ามเอาพิกัดในรูปไปทับพิกัดของบ้านที่ตัวมันเองเป็นคนชี้มา — วนเป็นงูกินหาง
   */
  matchedByCoords: boolean;
  matchConfidence: 'high' | 'medium' | 'ambiguous' | 'none' | null;
  matchReason: string | null;
  candidates: Candidate[];
  /** บ้านที่มิเตอร์อยู่ใกล้จุดถ่ายรูปใบนี้ เรียงจากใกล้ไปไกล (ดู refreshNearby) */
  nearby: NearbyChoice[];
  warnings: string[];

  unit: number | null;
  /** ความมั่นใจของ AI เป็นเปอร์เซ็นต์ (0–100) ไว้แสดงบนจอเท่านั้น — ที่ส่งขึ้นไปคือค่าดิบ */
  confidence: number | null;
  confirmHighUsage: boolean;
  /** ยืนยันแล้วว่าจำนวนหลักที่เปลี่ยนไปถูกต้อง (เช่นเปลี่ยนมิเตอร์รุ่นคนละหลัก) */
  confirmDigitChange: boolean;
  /** ยืนยันแล้วว่าเลขที่ AI อ่านมาไม่ชัดนั้นตรงกับหน้าปัดจริง */
  confirmLowConfidence: boolean;
  /** ยืนยันแล้วว่าเป็นรูปที่ถ่ายใหม่ ไม่ใช่รูปเดิมที่ส่งซ้ำ */
  confirmDuplicateLocation: boolean;
  /** ยืนยันแล้วว่าเลขที่ต่ำลงเกิดจากเปลี่ยนมิเตอร์ใหม่ ไม่ใช่ไปอ่านหน้าปัดของหลังข้าง ๆ มา */
  confirmMeterReset: boolean;
  /**
   * เลขปิดของมิเตอร์ตัวเก่า ณ วันที่ถอดออก — ต้องมีคู่กับ confirmMeterReset เสมอ
   *
   * ขาดตัวนี้แล้วหน่วยของรอบที่เปลี่ยนมิเตอร์จะหายไปทั้งก้อน (หลังบ้านคิด
   * เลขใหม่ − เลขตั้งต้น ซึ่งติดลบ) = ลูกบ้านได้ใช้น้ำฟรีหนึ่งรอบโดยไม่มีใครเห็น
   */
  oldMeterFinalUnit: number | null;
  /** ยืนยันแล้วว่าใช้รูปถูกใบ ทั้งที่วันถ่ายเก่ากว่ารอบที่ออก */
  confirmStalePhoto: boolean;
  /**
   * เจ้าหน้าที่ติ๊กแล้วว่าเทียบตัวเลขกับหน้าปัดในภาพเอง — ใช้กับใบที่ระบบอ่านมาไม่ถึงเกณฑ์
   *
   * จากการทดลอง (meter-bill.xlsx) ภาพกลุ่มที่ค่าความเชื่อมั่นต่ำกว่าเกณฑ์อ่านถูกเพียง
   * 30.5% และกลุ่มที่ระบบไม่ให้ค่าความเชื่อมั่นเลยอ่านถูก 0% — ปล่อยให้ออกบิลด้วย
   * ตัวเลขพวกนี้โดยไม่มีคนดูคือออกบิลผิดเป็นส่วนใหญ่
   */
  verifiedByStaff: boolean;
  /** เลขของแถวนี้มาจากการครอปแล้วอ่านใหม่ ไม่ใช่การอ่านรูปเต็มใบตอนแรก */
  croppedRead: boolean;

  /**
   * เลข + จำนวนหลัก + ความมั่นใจที่ AI อ่านมา เก็บแยกจาก unit ที่คนแก้เองได้
   * ด่านจำนวนหลัก/ความชัดของหลังบ้านต้องตรวจกับเลขที่ AI เห็นจริง ไม่ใช่เลขที่คนพิมพ์ทับ
   */
  ocrUnit: number | null;
  meterDigits: number | null;
  /** ค่าดิบ 0–1 ตามที่หลังบ้านใช้ (ตัดที่ 0.85) — เก็บก่อนปัดเป็นเปอร์เซ็นต์ */
  ocrConfidence: number | null;

  status: RowStatus;
  error: string | null;
  /** รหัสด่านที่หลังบ้านตีกลับมา ใช้เลือกปุ่มยืนยัน (ดู CONFIRM_STEPS) */
  errorCode: string | null;
  billId: number | null;
}

/**
 * สแกนมิเตอร์หลายรูปพร้อมกัน
 *
 * งานหนักทั้งหมดอยู่ที่ POST /bills/scan-batch ของหลังบ้าน — อ่านเลขทุกใบ
 * แล้วจับคู่กับบ้านจาก **เลขมิเตอร์** (ยอดสะสมที่แต่ละบ้านห่างกันมาก)
 * ไม่ใช่ GPS ซึ่งแยกบ้านที่ห่างกัน 8–20 ม. ไม่ได้จริง
 *
 * หน้านี้ทำแค่ 3 อย่าง: ส่งรูปไปให้วิเคราะห์ · ให้คนตรวจ/แก้ · ยิงออกบิลทีละใบ
 * สองอย่างแรกเดินเองตั้งแต่เลือกรูป (ดู scheduleAutoAnalyze / runAfterAnalyze)
 *
 * อ่านเลขเสร็จแล้วเดินสองจังหวะ: ใบที่**พิกัดในรูปยืนยันบ้านได้แบบตรงแปะ** (instantRows)
 * ยิงออกบิลเลยไม่ต้องถาม — จบคิวนั้นแล้วค่อยขึ้นกล่องถามเรื่องใบที่เหลือ
 *
 * ⚠️ ตามที่เจ้าของโปรเจกต์สั่ง กล่องนั้นเสนอออกบิล **ทุกใบที่เลือกบ้านแล้ว**
 *    ไม่ใช่เฉพาะใบที่ยืนยันบ้านได้ — ด่านฝั่งหน้าเว็บ (พิกัดยืนยัน · AI ≥ 85% · วันถ่าย ·
 *    หน่วยพุ่ง · คำเตือนจากหลังบ้าน) กลายเป็นแค่ "ป้ายเตือน" ไม่ได้กันคิวอีกต่อไป
 *    สิ่งเดียวที่ยังกันอยู่คือกล่องถามยืนยันก่อนคิวเริ่มเดิน (forceConfirm) กับด่านที่
 *    blockingIssue() จับได้ (ไม่มีบ้าน · ไม่มีเลข · ซ้ำในกอง · มีบิลรอบนี้แล้ว) ซึ่งยิงไปก็ไม่ผ่าน
 *
 *    ด่านฝั่งหลังบ้านยังทำงานครบทุกใบเหมือนเดิม ธง confirm_* ไม่เคยถูกส่งเป็น true เอง
 *    ใบที่ติดด่านของหลังบ้านยังตกมาให้คนกดยืนยันอยู่ — ตรงนั้นห้ามถอด
 */
@Component({
  selector: 'app-batch-scan',
  standalone: true,
  imports: [CommonModule, FormsModule, MeterCropperComponent, DeviceLocationComponent],
  templateUrl: './batch-scan.html',
  styleUrls: ['./batch-scan.css']
})
export class BatchScanComponent implements OnInit, OnDestroy {
  private meterReadingService = inject(MeterReadingService);
  private unassignedService = inject(UnassignedService);
  private memberService = inject(MemberService);
  private villageService = inject(VillageService);
  private auth = inject(AuthService);
  private print = inject(BillPrintService);
  private cdr = inject(ChangeDetectorRef);

  /**
   * เพดานภาพต่อหนึ่งชุด
   *
   * ⚠️ ห้ามเกิน ScanBatchService.MAX_FILES ของหลังบ้าน (ตอนนี้ 300) เพราะชุดที่เกิน
   *    จะถูกตีกลับทั้งชุดหลังจากคนยืนรอระบบอ่านจนครบแล้ว ซึ่งเสียเวลากว่าการ
   *    ห้ามตั้งแต่ตอนเลือกภาพ — ตั้งต่ำกว่าได้ (ค่านี้คือเพดานที่หน้างานใช้จริง)
   */
  readonly maxFiles = 200;

  members: any[] = [];
  villages: Village[] = [];
  rows: ScanRow[] = [];
  readonly billingMonths = this.print.monthOptions(6);

  /** ทั้งกองใช้รอบบิลเดียวกัน — หลังบ้านคิดเลขตั้งต้นของทุกบ้านจากเดือนนี้ */
  billingKey = this.billingMonths[0].key;
  /** จำกัดบ้านที่เอามาจับคู่ให้เหลือหมู่บ้านเดียว ลดโอกาสจับคู่ผิดโดยไม่จำเป็น */
  villagesId: number | null = null;

  isAnalyzing = false;
  isSaving = false;
  progress = { done: 0, total: 0 };
  replaceExisting = false;

  /**
   * กล่องถามก่อนยิงทั้งกอง — null = ไม่มีอะไรค้างถาม
   *
   * เป็นจุดเดียวที่เหลือให้คนเบรกก่อนบิลออก เพราะคิวชุดนี้ไม่ได้กรองด้วย autoSavable() แล้ว
   * เก็บเป็นตัวเลข ณ ตอนอ่านเลขเสร็จไว้โชว์เฉย ๆ ส่วนคิวจริงคิดใหม่ตอนกดยืนยัน (คนแก้แถวได้
   * ระหว่างที่กล่องค้างอยู่ ถ้าใช้ตัวเลขเก่าจะยิงคนละชุดกับที่เห็นบนจอ)
   */
  forceConfirm: { total: number; skipped: number } | null = null;

  /** คิวที่กำลังเดินคือชุด "พิกัดตรงแปะ" — จบแล้วต้องถามต่อเรื่องใบที่เหลือ */
  private askAfterQueue = false;

  /** ระยะที่ถือว่าพิกัดในรูป "ยืนยัน" บ้านหลังนั้นได้ — สั้นกว่าระยะที่ใช้เดาบ้านครึ่งหนึ่ง */
  private readonly confirmMeters = 25;

  /**
   * ไกลกว่านี้ถือว่าพิกัดในรูป "ค้าน" บ้านที่จับคู่มาจากเลขมิเตอร์
   * GPS มือถือเพี้ยนได้ 5–20 ม. บวกกับพิกัดมิเตอร์ที่จดไว้เพี้ยนได้อีกพอกัน
   * เกิน 50 ม. จึงไม่ใช่ความคลาดเคลื่อนแล้ว แต่เป็นคนละบ้าน
   */
  private readonly conflictMeters = 50;

  /** ต่ำกว่านี้ถือว่าระบบยังอ่านเลขไม่ชัดพอจะปล่อยผ่านโดยไม่มีคนดู */
  readonly trustedConfidence = OCR_CONFIDENCE_PERCENT;

  /**
   * ต่ำกว่านี้ห้ามออกบิลด้วยเลขที่ AI อ่านมา — **ด่านตาย ไม่มีปุ่มยืนยันให้กดผ่าน**
   *
   * ต่างจาก trustedConfidence (85) ที่แค่กันไม่ให้ระบบออกบิลเอง ใบที่ AI อ่านได้ 43-79%
   * เดิมยังกดออกบิลได้ด้วยเลขของ AI ตรง ๆ ซึ่งเป็นเลขที่ไม่มีใครเทียบกับหน้าปัดเลยสักคน
   * — คนกดเห็นแค่ตัวเลขในช่อง ไม่ได้เห็นว่าหลักไหนที่ AI เดา
   *
   * ทางออกมีสองทางและทั้งสองทางแปลว่ามีคนดูหน้าปัดแล้วจริง ๆ:
   *   1. พิมพ์เลขเองทับ (เลขในช่องต่างจากที่ AI อ่าน) — ด่านนี้ปล่อยผ่านทันที
   *   2. กด "ครอปช่องตัวเลขแล้วอ่านใหม่" จนได้คะแนนถึงเกณฑ์
   */
  private readonly minBillConfidence = 80;

  /**
   * ต่ำกว่านี้คือ "อ่านแทบไม่ออก" ต้องขึ้นเตือนสีส้มให้เห็นชัดในแถว
   * แต่ยัง**ไม่ใช่ด่าน** — คนแก้เลขเองแล้วกดออกบิลได้ตามปกติ ต่างจากใบที่ไม่มีรูป
   */
  private readonly weakConfidence = 50;

  membersFailed = false;
  isLoadingMembers = true;
  pendingRestore: StoredQueue | null = null;

  private stopRequested = false;
  private seq = 0;
  private isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

  /** ปิดแท็บกลางคิว = บิลออกไปครึ่งกองแล้วไม่มีใครรู้ว่าถึงใบไหน */
  private readonly warnBeforeUnload = (event: BeforeUnloadEvent) => {
    if (!this.isBusy) return;
    event.preventDefault();
    event.returnValue = '';
  };

  ngOnInit(): void {
    if (!this.isBrowser) return;

    window.addEventListener('beforeunload', this.warnBeforeUnload);
    this.pendingRestore = loadQueue(this.auth.admin()?.id ?? null);
    this.loadMembers();

    this.villageService.getVillages().subscribe({
      next: (villages) => {
        this.villages = villages ?? [];
        // มีหมู่บ้านเดียว (กรณีปกติ) เลือกให้เลย จะได้ไม่ต้องกดเอง
        if (this.villages.length === 1) this.villagesId = this.villages[0].id;
        this.cdr.detectChanges();
      },
      error: (err) => console.error('โหลดรายชื่อหมู่บ้านไม่สำเร็จ:', err)
    });
  }

  ngOnDestroy(): void {
    if (this.isBrowser) window.removeEventListener('beforeunload', this.warnBeforeUnload);
    if (this.autoAnalyzeTimer) clearTimeout(this.autoAnalyzeTimer);
    this.rows.forEach((row) => this.releasePreview(row));
  }

  private releasePreview(row: ScanRow): void {
    if (row.previewUrl) URL.revokeObjectURL(row.previewUrl);
  }

  loadMembers(): void {
    this.isLoadingMembers = true;
    this.membersFailed = false;

    this.memberService.getMembers().subscribe({
      next: (members) => {
        this.members = members ?? [];
        this.isLoadingMembers = false;
        // รายชื่อบ้านมาช้ากว่าการเลือกรูปได้ (คนเปิดหน้าแล้วกดเลือกทันที) ตอนนั้น
        // matchByCoords ยังไม่มีบ้านให้เทียบเลยคืนมือเปล่า ถ้าไม่ไล่จับคู่ซ้ำตรงนี้
        // ทั้งกองจะไม่มีบ้านให้เลยทั้งที่พิกัดครบ แล้วไม่มีอะไรมาเรียกให้อีกแล้ว
        this.rows.forEach((row) => this.matchByCoords(row));
        this.refreshAllNearby();
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.error('ดึงรายชื่อลูกบ้านไม่สำเร็จ:', err);
        this.isLoadingMembers = false;
        this.membersFailed = true;
        this.cdr.detectChanges();
        toast.error(extractErrorMessage(err, 'โหลดรายชื่อบ้านไม่สำเร็จ กรุณาลองใหม่อีกครั้ง'), { id: 'member-load-error' });
      }
    });
  }

  stopQueue(): void {
    if (!this.isSaving) return;
    this.stopRequested = true;
    toast.success('ระบบจะหยุดหลังออกบิลรายการที่ค้างอยู่เสร็จ', { id: 'batch-stop' });
  }

  // ==========================================
  // เลือกรูป
  // ==========================================

  async onFilesPicked(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement | null;
    const picked = Array.from(input?.files ?? []);
    // ล้างค่าใน input ไม่งั้นเลือกโฟลเดอร์เดิมซ้ำจะไม่มี event ให้จับ
    if (input) input.value = '';

    // เลือกทั้งโฟลเดอร์จะมีไฟล์อื่นติดมาด้วย (.txt, .DS_Store) คัดเฉพาะรูป
    const images = picked.filter((file) => file.type.startsWith('image/'));
    const skipped = picked.length - images.length;
    if (!images.length) {
      if (picked.length) toast.error('ไม่พบไฟล์ภาพในตำแหน่งที่เลือก', { id: 'batch-no-image' });
      return;
    }

    // เลือกโฟลเดอร์เดิมซ้ำเป็นเรื่องปกติมาก ถ้าไม่กันจะได้รูปเดิมสองแถวแล้วชนกันเอง
    const known = new Set(this.rows.map((row) => row.fileKey));
    const fresh = images.filter((file) => !known.has(this.keyOf(file)));
    const duplicated = images.length - fresh.length;

    const room = this.maxFiles - this.rows.length;
    if (room <= 0) {
      toast.error(`เลือกได้ครั้งละไม่เกิน ${this.maxFiles} ภาพ`, { id: 'batch-limit' });
      return;
    }

    const taking = fresh.slice(0, room);
    for (const file of taking) {
      this.rows.push(await this.buildRow(file));
    }

    // จับคู่บ้านจากพิกัดในรูปได้ตั้งแต่ตอนนี้ ไม่ต้องรอหลังบ้านอ่านเลขเสร็จ
    this.rows.forEach((row) => this.matchByCoords(row));
    this.refreshAllNearby();
    // ต้องตั้งรอบบิลให้ตรงกับวันถ่าย "ก่อน" ยิงอ่าน เพราะเลขตั้งต้นที่หลังบ้านใช้จับคู่บ้าน
    // คิดจากรอบบิลที่ส่งไปด้วย — ส่งเดือนผิดคือได้เลขตั้งต้นผิดแล้วจับคู่ผิดตั้งแต่ต้นทาง
    this.syncBillingToPhotos();
    this.persist();
    this.cdr.detectChanges();

    // ย่อรูปไว้เบื้องหลัง กว่าจะไล่ตรวจเสร็จก็พร้อมส่งพอดี (ดู photoData)
    void this.preparePhotos();
    this.scheduleAutoAnalyze();

    if (skipped > 0) toast.success(`ข้ามไฟล์ที่ไม่ใช่ภาพ ${skipped} ไฟล์`, { id: 'batch-skipped' });
    if (duplicated > 0) toast.success(`ข้ามภาพที่มีอยู่ในคิวแล้ว ${duplicated} ภาพ`, { id: 'batch-dup-file' });
    if (fresh.length > taking.length) {
      toast.error(`เพิ่มได้อีก ${room} ภาพ ส่วนที่เหลือยังไม่ถูกเพิ่ม`, { id: 'batch-limit' });
    }
  }

  private keyOf(file: File): string {
    return `${file.name}|${file.size}|${file.lastModified}`;
  }

  // ==========================================
  // อ่านเลขเองตั้งแต่เลือกรูป
  // ==========================================

  /**
   * หน่วงก่อนยิงอ่านเอง — เลือกหลายรูปแล้วกดเลือกเพิ่มอีกชุดตามหลังเป็นเรื่องปกติ
   * (โฟลเดอร์ละซอย หรือกดพลาดแล้วเลือกใหม่) ยิงทันทีที่ input แรกเปลี่ยนจะได้สองรอบ
   * แล้วชุดหลังต้องรอชุดแรกจบก่อนเพราะ isBusy ค้างอยู่ — รวมเป็นรอบเดียวจบเร็วกว่า
   */
  private readonly autoAnalyzeDelayMs = 1200;
  private autoAnalyzeTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * เลือกรูปแล้วอ่านเลขให้เลย ไม่ต้องกดปุ่ม
   *
   * ปุ่ม "อ่านเลข" ยังอยู่ เพราะรอบที่ยิงเองอาจล้มทั้งชุด (เน็ตหลุดกลางทาง) แล้วต้องมี
   * ทางกดซ้ำ — แต่ทางปกติต้องไม่ต้องกด เจ้าหน้าที่เลือกรูปเสร็จก็ควรได้ไปตรวจผลเลย
   */
  private scheduleAutoAnalyze(): void {
    if (!this.isBrowser) return;
    if (this.autoAnalyzeTimer) clearTimeout(this.autoAnalyzeTimer);

    this.autoAnalyzeTimer = setTimeout(() => {
      this.autoAnalyzeTimer = null;
      // กดปุ่มเองทัน หรือกำลังออกบิลค้างอยู่ → ปล่อยผ่าน ไม่แย่งคิวกัน
      if (this.isBusy || !this.analyzableRows.length) return;
      this.analyze();
    }, this.autoAnalyzeDelayMs);
  }

  /**
   * ตั้งรอบบิลตามเดือนของวันถ่ายที่พบมากที่สุดในกอง
   *
   * ค่าตั้งต้นคือ "เดือนนี้" ซึ่งผิดทันทีที่ไปจดสิ้นเดือนแล้วมานั่งอัปวันที่ 1–2 ของ
   * เดือนถัดไป (เกิดประจำ) บิลทั้งกองจะไปลงเดือนใหม่ เดือนที่ใช้น้ำจริงไม่มีบิล
   * แถมกินโควตา "1 บ้าน 1 บิลต่อเดือน" ของเดือนที่ยังไม่ได้ไปจดอีก
   *
   * ใช้เสียงข้างมากเพราะกองหนึ่งคือรอบเดินจดรอบเดียว รูปหลงมาจากวันอื่นหนึ่งสองใบ
   * ต้องไม่ลากทั้งกองตาม (ใบพวกนั้นจะโดนเตือนรายแถวเองที่ isOutsideBillingMonth)
   */
  private syncBillingToPhotos(): void {
    // ออกบิลไปแล้วบางใบ = ใบที่ออกไปใช้รอบเดิม เปลี่ยนตอนนี้จะเหลือกองที่คนละรอบกัน
    if (this.rows.some((row) => row.status === 'saved')) return;

    const votes = new Map<string, number>();
    for (const row of this.rows) {
      const key = this.suggestedBillingKey(row);
      if (key) votes.set(key, (votes.get(key) ?? 0) + 1);
    }
    if (!votes.size) return;

    const [winner] = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
    if (winner === this.billingKey) return;

    // เลือกได้แค่เดือนที่มีในลิสต์ (ย้อนหลัง 6 เดือน) รูปเก่ากว่านั้นปล่อยให้คนเลือกเอง
    const option = this.billingMonths.find((m) => m.key === winner);
    if (!option) return;

    this.billingKey = option.key;
    this.onBillingKeyChanged();
    toast.success(`กำหนดรอบบิลเป็น ${option.label} ตามวันที่ถ่ายภาพแล้ว`, { id: 'batch-billing-auto' });
  }

  /** รอบเดือนที่รูปใบนี้ควรลง ตามวันที่ถ่าย — null เมื่อรูปไม่มีวันถ่ายติดมา */
  private suggestedBillingKey(row: ScanRow): string | null {
    // ไม่มีประวัติการจดรายบ้านในหน้านี้ (ต้องยิง API ต่อบ้าน) จึงเทียบได้แค่ระดับเดือน
    // ปฏิทิน ส่วนการเลื่อนรอบตามวันจดประจำของบ้านเป็นงานของโหมดทีละหลัง
    return row.capturedAt ? suggestBillingMonth(row.capturedAt, null).key : null;
  }

  /** วันถ่ายของรูปใบนี้อยู่คนละเดือนกับรอบบิลที่ตั้งไว้ทั้งกอง */
  isOutsideBillingMonth(row: ScanRow): boolean {
    const key = this.suggestedBillingKey(row);
    return key !== null && key !== this.billingKey;
  }

  /** ชื่อรอบเดือนตามวันถ่ายของรูปใบนี้ (ภาษาไทย พ.ศ.) — ใช้ในข้อความเตือน */
  private suggestedBillingLabel(row: ScanRow): string {
    if (!row.capturedAt) return '—';

    const suggested = suggestBillingMonth(row.capturedAt, null);
    return this.print.monthLabel(suggested.month, suggested.year);
  }

  /**
   * อ่านวันถ่ายกับพิกัดจากไฟล์ต้นฉบับเองตั้งแต่ตอนเลือกรูป
   *
   * เดิมหน้านี้รอค่าจาก `photo_taken` ที่หลังบ้านส่งกลับมาอย่างเดียว พอหลังบ้าน
   * อ่านไม่ได้หรือยังไม่ได้ทำส่วนนั้น ทุกแถวจะว่างเปล่า — ไม่มีวันถ่ายให้ลง reading_date
   * (บิลไปลงวันที่กดบันทึกแทนวันที่ไปจดจริง) และไม่มีพิกัดให้จับคู่บ้าน
   * ทั้งที่ข้อมูลอยู่ในไฟล์ที่อยู่ในมือเราตั้งแต่แรกแล้ว
   */
  private async buildRow(file: File): Promise<ScanRow> {
    const meta = await readPhotoMetadata(file);
    const coords = toCoords(meta.latitude, meta.longitude);

    return {
      seq: ++this.seq,
      clientUuid: newClientUuid(),
      file,
      fileKey: this.keyOf(file),
      fileName: file.name,
      previewUrl: URL.createObjectURL(file),
      brokenImage: false,
      capturedAt: parseCaptureDate(meta.captureDate),
      latitude: coords?.lat ?? null,
      longitude: coords?.lng ?? null,
      photoData: null,
      memberId: null,
      matchedBy: 'none',
      matchedByCoords: false,
      matchConfidence: null,
      matchReason: null,
      candidates: [],
      nearby: [],
      warnings: [],
      unit: null,
      confidence: null,
      confirmHighUsage: false,
      confirmDigitChange: false,
      confirmLowConfidence: false,
      confirmDuplicateLocation: false,
      confirmStalePhoto: false,
      confirmMeterReset: false,
      verifiedByStaff: false,
      oldMeterFinalUnit: null,
      croppedRead: false,
      ocrUnit: null,
      meterDigits: null,
      ocrConfidence: null,
      status: 'pending',
      error: null,
      errorCode: null,
      billId: null
    };
  }

  /** ห่อไว้เป็นเมธอดเพื่อให้เทสต์แทนได้ — jsdom เปิดรูปจริงไม่ได้ */
  private photoDataUrl(file: Blob): Promise<string | null> {
    return this.isBrowser ? photoDataUrl(file) : Promise.resolve(null);
  }

  /**
   * ย่อรูปทีละใบไว้ล่วงหน้า เพื่อแนบไปกับบิลตอนออก (หลักฐานว่าเลขมาจากหน้าปัดจริง)
   * ทำเบื้องหลังไม่บล็อกหน้าจอ ใบไหนแปลงไม่ได้ก็ปล่อยเป็น null แล้วออกบิลโดยไม่มีรูป
   */
  private async preparePhotos(): Promise<void> {
    for (const row of this.rows) {
      if (!row.file || row.photoData) continue;

      row.photoData = await this.photoDataUrl(row.file);
      this.cdr.detectChanges();
    }
  }

  /**
   * จับคู่บ้านจากพิกัดที่ติดมากับรูป — ตัวสำรองของการจับคู่ด้วยเลขมิเตอร์
   *
   * หลังบ้านจับคู่จากเลขมิเตอร์ซึ่งแม่นกว่า จึงไม่ทับของที่หลังบ้านเสนอมาแล้ว
   * แต่ตอนที่ยังไม่ได้กดอ่านเลข หรือหลังบ้านอ่านไม่ออก พิกัดในรูปคือข้อมูลเดียวที่เหลือ
   *
   * ⚠️ GPS มือถือคลาดเคลื่อน 5–20 ม. ส่วนบ้านห่างกัน 8–20 ม. — จับคู่ได้แต่ห้ามเชื่อสนิท
   *    จึงตั้งเป็น "ควรตรวจก่อน" เสมอ ไม่ใช่ "มั่นใจสูง" และคนยังต้องกดออกบิลเองอยู่ดี
   */
  private matchByCoords(row: ScanRow): void {
    if (row.matchedBy === 'manual' || row.memberId || row.status === 'saved') return;
    if (row.latitude === null || row.longitude === null) return;

    const photo = { lat: row.latitude, lng: row.longitude };
    // ใช้เพดานเดียวกับที่ใช้ตัดสินว่าพิกัด "ค้าน" บ้านที่เลือก และช่วงห่างเดียวกับที่ใช้
    // ตัดสินว่ามีหลังอื่นใกล้พอ ๆ กัน — สองที่นี้ต้องขยับพร้อมกันเสมอ ไม่งั้นป้ายบนจอ
    // กับด่านออกบิลจะตอบคนละอย่างสำหรับรูปใบเดียวกัน
    const match = pickNearest(
      photo,
      this.matchableMembers,
      (member) => toCoords(member?.latitude, member?.longitude),
      { maxMeters: this.conflictMeters, minMargin: this.rivalMarginMeters }
    );

    // ═══ ห้ามให้พิกัดแตะบ้านในกลุ่มมิเตอร์ที่ติดกันเลย ═══
    //
    // มิเตอร์ในกลุ่มห่างกัน 30 ซม. ส่วนค่าที่วัดได้แกว่งเป็นเมตร "หลังที่ใกล้ที่สุด"
    // จึงเป็นผลของเสียงรบกวน ไม่ใช่ตำแหน่งจริง — เติมให้แล้วคนจะกดยืนยันตาม เพราะมัน
    // มาพร้อมตัวเลขเป็นเมตรที่ดูน่าเชื่อถือ ทั้งที่วัดใหม่อีกรอบอาจได้อีกหลังหนึ่ง
    //
    // ต้องดักก่อนสาขา ambiguous ด้วย ไม่งั้นทุกใบของกำแพงนี้จะถูกส่งเข้า reportAmbiguous
    // ซึ่งแนะนำให้ "ไปวัดพิกัดสองหลังนี้ใหม่" — คำแนะนำที่ทำตามแล้วก็ไม่มีอะไรดีขึ้น
    // เพราะปัญหาไม่ได้อยู่ที่ค่าที่จดไว้ แต่อยู่ที่เพดานความละเอียดของ GPS เอง
    if (match.kind !== 'none' && this.clusterMembers(match.item).length) {
      row.matchConfidence = 'ambiguous';
      row.matchReason =
        `พิกัดในภาพตกอยู่ในกลุ่มมิเตอร์ที่ติดกัน (${match.item.cluster_group_id}) ` +
        'ซึ่งแต่ละตัวห่างกันราว 30 ซม. — พิกัดแยกไม่ได้ กรุณาเลือกบ้านตามลำดับตำแหน่งซ้าย→ขวา';
      return;
    }

    // มีบ้านใกล้ ๆ อยู่หลายหลังจนชี้ขาดไม่ได้ — บอกให้รู้ว่าลังเลระหว่างหลังไหน
    // ห้ามหยิบ match.item มาเติมให้เด็ดขาด ตัวมันคือ "หลังที่ใกล้กว่าอีกไม่กี่เมตร"
    // ซึ่งเป็นระยะที่ GPS เพี้ยนได้อยู่แล้ว การเติมให้เท่ากับเดาแล้วให้คนเซ็นรับรอง
    if (match.kind === 'ambiguous') {
      row.matchConfidence = 'ambiguous';
      row.matchReason =
        `พิกัดในภาพอยู่ระหว่างบ้าน ${match.item.house_no} (ห่าง ${Math.round(match.meters)} ม.) ` +
        `กับ ${match.rival.house_no} (ห่าง ${Math.round(match.rivalMeters)} ม.) ` +
        `ต่างกันแค่ ${Math.round(match.rivalMeters - match.meters)} ม. ` +
        'ซึ่งน้อยกว่าที่ GPS มือถือเพี้ยนได้ — ดูภาพแล้วเลือกด้วยตนเอง';

      this.reportAmbiguous(row, photo, match.item, match.meters, match.rival, match.rivalMeters);
      return;
    }

    if (match.kind === 'none') return;

    row.memberId = match.item.id;
    row.matchedBy = 'system';
    row.matchedByCoords = true;
    row.matchConfidence = 'medium';
    row.matchReason =
      `จับคู่จากพิกัดในภาพ — ห่างจากมิเตอร์ของบ้านเลขที่ ${match.item.house_no} ` +
      `ประมาณ ${Math.round(match.meters)} เมตร กรุณาเทียบกับภาพอีกครั้ง`;
  }

  /**
   * รูปที่ระบบชี้ขาดไม่ได้ ปล่อยลง terminal ใบละครั้ง
   *
   * matchByCoords ถูกไล่ซ้ำทั้งกองหลายรอบ (รายชื่อบ้านมาถึง · เลือกรูปเพิ่ม · หลังบ้านตอบ)
   * ถ้าไม่กันไว้ กองใหญ่ ๆ จะได้ log เป็นพันบรรทัดจนอ่านไม่ออกว่าจุดไหนซ้ำจริง
   */
  private readonly loggedAmbiguous = new Set<string>();

  private reportAmbiguous(
    row: ScanRow,
    photo: LatLng,
    nearest: any,
    meters: number,
    rival: any,
    rivalMeters: number
  ): void {
    if (this.loggedAmbiguous.has(row.fileKey)) return;
    this.loggedAmbiguous.add(row.fileKey);

    logAmbiguousMatch({
      source: 'batch-scan',
      photo,
      nearest: { houseNo: nearest?.house_no, meters },
      rival: { houseNo: rival?.house_no, meters: rivalMeters }
    });
  }

  // ==========================================
  // พิกัดบ้านที่เสีย — ต้นเหตุที่รูปกับบ้าน "พิกัดไม่ตรงกัน" สักที
  // ==========================================

  /**
   * ใจกลางหมู่บ้าน คิดจากพิกัดของบ้านทุกหลัง (ค่ากลาง ไม่ใช่ค่าเฉลี่ย — ดู medianCoords)
   * ต่ำกว่า 3 หลังยังบอกไม่ได้ว่าหลังไหนคือตัวประหลาด
   */
  private get villageCenter(): LatLng | null {
    const points = this.members
      .map((m) => toCoords(m?.latitude, m?.longitude))
      .filter((p): p is LatLng => p !== null);

    return points.length >= 3 ? medianCoords(points) : null;
  }

  /**
   * ใจกลางของกองรูปที่กำลังอ่าน — มีไว้ให้แถบเทียบตำแหน่งเครื่องวาดอย่างเดียว
   *
   * ต่างจาก villageCenter ตรงที่คิดจากพิกัดในรูป ไม่ใช่พิกัดในทะเบียน จึงตอบได้ว่า
   * "กองนี้ถ่ายมาจากแถวไหน" ไม่ใช่ "หมู่บ้านอยู่ตรงไหน" — คนละคำถามกัน
   *
   * ⚠️ ห้ามเอาไปใช้ในด่านของ autoSavable() ทุกกรณี ค่านี้ขยับตามรูปที่เลือกมาในกอง
   *    ใบที่ผ่านด่านวันนี้กับพรุ่งนี้จะไม่เหมือนกันทั้งที่รูปใบเดิม
   */
  get batchCenter(): LatLng | null {
    const points = this.rows
      .map((row) => toCoords(row.latitude, row.longitude))
      .filter((p): p is LatLng => p !== null);

    return medianCoords(points);
  }

  readonly photoCoordsHint = PHOTO_COORDS_HINT;

  /**
   * รูปในกองที่ไม่มีพิกัดติดมา — ขึ้นคำอธิบายรวมครั้งเดียว ไม่ใช่ต่อท้ายทุกแถว
   *
   * ทั้งกองมักพลาดด้วยเหตุเดียวกัน (เลือกผ่านคลังภาพของ Android ซึ่งตัดพิกัดออกให้เอง)
   * เขียนซ้ำ 30 แถวก็ไม่ได้ช่วยให้แก้ถูกขึ้น มีแต่ดันแถวที่ต้องตรวจจริงตกจอ
   */
  get rowsMissingCoords(): number {
    return this.rows.filter((row) => row.latitude === null || row.longitude === null).length;
  }

  /** พิกัดที่บ้านหลังนี้เก็บไว้ใช้ไม่ได้ — ไม่มี หรืออยู่ไกลจากหมู่บ้านคนละเรื่อง */
  private isMemberCoordsBroken(member: any): boolean {
    const coords = toCoords(member?.latitude, member?.longitude);
    if (!coords) return true;

    return isFarFrom(this.villageCenter, coords);
  }

  /** บ้านหลังนี้พิกัดเสีย และรูปใบนี้มีพิกัดที่เอาไปแก้ได้ */
  needsCoordsRepair(row: ScanRow): boolean {
    if (row.latitude === null || row.longitude === null) return false;
    // จับคู่ด้วยพิกัดมาเอง แล้วจะเอาพิกัดไปเทียบกับพิกัดไม่ได้ วนเป็นงูกินหาง
    if (row.matchedBy === 'none' || row.matchedByCoords) return false;

    const member = this.members.find((m) => m.id === Number(row.memberId));
    return !!member && this.isMemberCoordsBroken(member);
  }

  /**
   * บอกว่าบ้านหลังนี้พิกัดไม่ตรงกับรูป — รายงานอย่างเดียว ไม่เขียนทับให้เอง
   *
   * ปัญหาต้นทางคือบ้านจำนวนหนึ่งถูกลงทะเบียนตอนที่ระบบยังยอมรับพิกัดที่เครื่องเดาจากเน็ต
   * (คลาดเคลื่อนหลักสิบกิโล) รูปที่ถ่ายหน้ามิเตอร์จึงไม่มีทางตรงกับค่านั้นได้เลย
   *
   * ของเดิมหน้านี้ทับให้เงียบ ๆ หลังออกบิลผ่าน แต่การแก้ทะเบียนโดยไม่มีใครสั่งและ
   * ไม่มีใครเห็น ทำให้ตอนจับคู่ผิดหลัง (รูปถ่ายจากหน้าบ้านอื่น) พิกัดที่ถูกอยู่แล้วหายไป
   * โดยไม่เหลือร่องรอย — ตอนนี้จึงปล่อยเป็นบรรทัดรายงานลง terminal แล้วให้คนไปกดแก้
   * ที่หน้าทะเบียนลูกบ้าน ซึ่งมีทั้งปุ่มเติมพิกัดจากรูปและปุ่มยกพิกัดจากครั้งที่จดอยู่แล้ว
   */
  private reportCoordsMismatch(row: ScanRow): void {
    if (!this.needsCoordsRepair(row)) return;

    const member = this.members.find((m) => m.id === Number(row.memberId));
    if (!member) return;

    logCoordsMismatch({
      source: 'batch-scan',
      houseNo: member.house_no,
      memberId: member.id,
      saved: toCoords(member.latitude, member.longitude),
      photo: { lat: row.latitude!, lng: row.longitude! }
    });
  }

  /** บ้านที่เอามาจับคู่ได้ — ถ้าเลือกหมู่บ้านไว้ก็ตัดบ้านต่างหมู่บ้านออก ลดโอกาสจับผิด */
  private get matchableMembers(): any[] {
    if (!this.villagesId) return this.members;

    return this.members.filter((member) => {
      const villageId = member?.villages_id ?? member?.villages?.id ?? member?.village?.id;
      // บ้านที่ไม่ได้บอกหมู่บ้านมาต้องไม่ถูกตัดทิ้ง ไม่งั้นจะจับคู่ไม่ได้ทั้งที่มีพิกัดครบ
      return villageId == null || Number(villageId) === Number(this.villagesId);
    });
  }

  removeRow(row: ScanRow): void {
    if (this.isBusy) return;
    this.releasePreview(row);
    this.rows = this.rows.filter((r) => r !== row);
    this.persist();
  }

  clearAll(): void {
    if (this.isBusy) return;
    this.rows.forEach((r) => this.releasePreview(r));
    this.rows = [];
    this.progress = { done: 0, total: 0 };
    clearQueue();
  }

  onImageError(row: ScanRow): void {
    row.brokenImage = true;
  }

  onMemberChanged(row: ScanRow): void {
    row.matchedBy = row.memberId ? 'manual' : 'none';
    // บ้านที่แถวนี้เพิ่งเลือก/เพิ่งปล่อย ไปเปลี่ยนตัวเลือกที่เหลือของแถวอื่นทั้งกอง
    this.refreshAllNearby();
    this.persist();
  }

  onRowEdited(): void {
    this.persist();
  }

  // ==========================================
  // ส่งให้หลังบ้านอ่านเลข + จับคู่บ้าน
  // ==========================================

  get analyzableRows(): ScanRow[] {
    // ต้องมีตัวไฟล์ด้วย — แถวที่กู้มาจากคิวเก่าไม่มีรูปให้ส่งแล้ว
    return this.rows.filter((row) => !!row.file && (row.status === 'pending' || row.status === 'read_failed'));
  }

  /**
   * จำนวนภาพต่อหนึ่งคำขอตอนอ่านเลข
   *
   * ⚠️ ห้ามส่งทั้งกองในคำขอเดียว — กองเต็ม 200 ภาพจากมือถือคือหลายร้อยเมกะไบต์
   *    ในคำขอเดียว เน็ตหมู่บ้านหลุดกลางทางทีเดียวคือ "ล้มทั้งกอง" ต้องเริ่มใหม่หมด
   *    ทั้งที่ภาพที่อ่านไปแล้วไม่ได้ผิดอะไร แบ่งเป็นชุดย่อยแล้วชุดที่ล้มจะเสียแค่ชุดนั้น
   *    และแถบความคืบหน้าก็ขยับจริงระหว่างรอ ไม่ใช่ค้างที่ 0 จนจบ
   */
  private readonly analyzeChunkSize = 20;

  analyze(): void {
    if (this.isBusy) return;

    // กดเองทันก่อน → ทิ้งรอบที่ตั้งเวลาไว้ ไม่งั้นพอครบเวลาจะยิงซ้ำให้อีกกอง
    if (this.autoAnalyzeTimer) {
      clearTimeout(this.autoAnalyzeTimer);
      this.autoAnalyzeTimer = null;
    }

    const queue = this.analyzableRows;
    if (!queue.length) {
      toast.success('ไม่มีภาพที่ต้องอ่านตัวเลข', { id: 'batch-read-none' });
      return;
    }

    this.isAnalyzing = true;
    this.progress = { done: 0, total: queue.length };
    this.cdr.detectChanges();

    this.analyzeChunk(queue, 0, { failed: 0, lastError: null, high: 0, review: 0 });
  }

  /**
   * ยิงชุดย่อยทีละชุดแบบต่อคิวกัน (ชุดถัดไปเริ่มเมื่อชุดก่อนหน้าจบ ไม่ว่าจะสำเร็จหรือล้ม)
   *
   * ไล่ทีละชุดแทนการยิงพร้อมกัน เพราะ vision service อ่านทีละภาพอยู่แล้ว ยิงพร้อมกัน
   * หลายชุดมีแต่จะไปแย่งคิวกันเองแล้วช้ากว่าเดิม
   */
  private analyzeChunk(
    queue: ScanRow[],
    start: number,
    acc: { failed: number; lastError: unknown; high: number; review: number }
  ): void {
    if (start >= queue.length) {
      this.finishAnalyze(queue.length, acc);
      return;
    }

    const chunk = queue.slice(start, start + this.analyzeChunkSize);
    const billing = this.selectedBilling;

    const form = new FormData();
    // ชื่อ field ต้องเป็น 'files' ให้ตรงกับ FilesInterceptor ของหลังบ้าน
    chunk.forEach((row) => form.append('files', row.file!, row.fileName));
    form.append('billing_month', billing.month);
    form.append('billing_year', billing.year);
    if (this.villagesId) form.append('villages_id', String(this.villagesId));

    const next = () => {
      this.progress.done = Math.min(queue.length, start + chunk.length);
      this.persist();
      this.cdr.detectChanges();
      this.analyzeChunk(queue, start + chunk.length, acc);
    };

    this.meterReadingService.scanBatch(form).subscribe({
      next: (res: any) => {
        // index ที่หลังบ้านคืนมาเป็นลำดับ "ในคำขอนั้น" จึงต้องแมปกับชุดย่อยนี้เท่านั้น
        this.applyResults(chunk, res?.results ?? []);

        const summary = res?.summary;
        if (summary) {
          acc.high += Number(summary.high ?? 0);
          acc.review +=
            Number(summary.medium ?? 0) + Number(summary.ambiguous ?? 0) + Number(summary.none ?? 0);
        }
        next();
      },
      error: (err) => {
        acc.lastError = err;
        acc.failed += chunk.length;
        console.error('วิเคราะห์ภาพไม่สำเร็จ:', err);
        // ล้มเฉพาะชุดย่อยนี้ ชุดอื่นเดินต่อ — ภาพที่อ่านได้แล้วต้องไม่ถูกทิ้งเพราะชุดหลังล้ม
        chunk.forEach((row) => {
          row.status = 'read_failed';
          row.error = 'อ่านตัวเลขไม่สำเร็จ กรุณาลองใหม่ หรือบันทึกตัวเลขด้วยตนเองได้';
        });
        next();
      }
    });
  }

  private finishAnalyze(
    total: number,
    acc: { failed: number; lastError: unknown; high: number; review: number }
  ): void {
    this.isAnalyzing = false;
    this.cdr.detectChanges();

    const read = total - acc.failed;

    if (acc.failed && !read) {
      toast.error(extractErrorMessage(acc.lastError, 'อ่านภาพไม่สำเร็จ กรุณาลองใหม่อีกครั้ง'), {
        id: 'batch-read-error'
      });
    } else if (acc.failed) {
      // อ่านได้บางส่วนคือผลปกติของการแบ่งชุด ต้องบอกจำนวนตรง ๆ ว่าเหลือกี่ภาพที่ต้องกดใหม่
      toast.warning(
        `อ่านสำเร็จ ${read} ภาพ · ไม่สำเร็จ ${acc.failed} ภาพ — กดอ่านอีกครั้งเฉพาะภาพที่เหลือได้`,
        { id: 'batch-read-partial' }
      );
    } else {
      toast.success(
        acc.high || acc.review
          ? `อ่านครบ ${read} ภาพ — ความเชื่อมั่นสูง ${acc.high} · ต้องตรวจสอบ ${acc.review}`
          : `อ่านครบ ${read} ภาพแล้ว`,
        { id: 'batch-read-done' }
      );
    }

    // อ่านเลขเสร็จ → ยิงใบที่พิกัดตรงแปะเลย ที่เหลือค่อยขึ้นกล่องถาม
    if (read) this.runAfterAnalyze();
  }

  /** ผลลัพธ์อ้างอิงด้วย index ของไฟล์ที่ส่งไป ไม่ใช่ลำดับแถวบนจอ */
  private applyResults(queue: ScanRow[], results: any[]): void {
    for (const result of results) {
      const row = queue[Number(result?.index)];
      if (!row) continue;

      row.unit = this.toUnit(result?.reading?.meter_unit);
      row.confidence = this.toPercent(result?.reading?.confidence);

      // เก็บเลข/จำนวนหลัก/ความมั่นใจที่ AI อ่านมาไว้ก่อนที่ช่องกรอกจะถูกคนแก้
      // (ดู digitsToSend / confidenceToSend)
      row.ocrUnit = row.unit;
      row.ocrConfidence = this.toRawConfidence(result?.reading?.confidence);
      const digits = Number(result?.reading?.meter_digits);
      row.meterDigits = Number.isInteger(digits) && digits > 0 ? digits : null;
      row.matchConfidence = result?.confidence ?? 'none';
      row.matchReason = result?.reason ?? null;
      row.warnings = Array.isArray(result?.warnings) ? result.warnings : [];
      row.candidates = Array.isArray(result?.candidates) ? result.candidates : [];

      /**
       * ข้อมูลติดรูป — เขียนทับเฉพาะตอนที่รอบนี้อ่านได้จริง
       *
       * รูปที่ครอปแล้วส่งกลับมาอ่านใหม่ไม่มี EXIF เหลือให้หลังบ้านอ่าน (canvas เก็บแต่พิกเซล)
       * ถ้าล้างทิ้งทุกครั้ง วันถ่ายกับพิกัดที่ได้มาตอนอ่านรูปเต็มใบจะหายไป แล้วบิลจะไปลง
       * วันที่กดบันทึกแทนวันที่ไปจดจริง
       *
       * พิกัดต้องผ่าน toCoords ก่อนเสมอ — หลังบ้านส่ง null มาได้ และ Number(null) คือ 0
       * ซึ่งเป็นพิกัดกลางมหาสมุทรที่จะถูกส่งขึ้นไปเป็น "จุดที่ยืนถ่าย" ของบ้านหลังนั้น
       */
      const taken = result?.photo_taken;
      const captured = taken?.captured_at ? new Date(taken.captured_at) : null;
      if (captured && !isNaN(captured.getTime())) row.capturedAt = captured;

      const coords = toCoords(taken?.latitude, taken?.longitude);
      if (coords) {
        row.latitude = coords.lat;
        row.longitude = coords.lng;
      }

      // คนแก้บ้านเองไว้แล้วต้องไม่ให้ผลจากหลังบ้านทับ
      if (row.matchedBy !== 'manual') {
        const suggested = result?.suggestion?.members_id ?? null;
        row.memberId = suggested;
        row.matchedBy = suggested ? 'system' : 'none';
        // มาจากเลขมิเตอร์ ไม่ใช่จากพิกัด — พิกัดในรูปจึงเอาไปซ่อมพิกัดบ้านหลังนี้ได้
        row.matchedByCoords = false;

        // หลังบ้านจับคู่จากเลขมิเตอร์ไม่ได้ → ยังเหลือพิกัดในรูปให้ลองอีกทาง
        if (!suggested) this.matchByCoords(row);
      }

      row.status = row.unit === null ? 'read_failed' : 'ready';
      row.error = row.unit === null ? (result?.reason ?? 'อ่านเลขจากภาพนี้ไม่ได้ กรอกด้วยตนเองได้') : null;

      // คิดบ้านใกล้เคียงใหม่ท้ายสุด — ทั้งพิกัดในรูปและตัวเลือกที่หลังบ้านคัดมาเพิ่งเปลี่ยนไป
      // ทั้งคู่ และปุ่มต้องพกเลขตั้งต้น/หน่วยเฉลี่ยจาก candidates ชุดใหม่ไปด้วย
      this.refreshNearby(row);
    }
  }

  private toUnit(raw: unknown): number | null {
    const value = typeof raw === 'string' ? parseFloat(raw) : raw;
    return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
  }

  private toPercent(raw: unknown): number | null {
    const value = typeof raw === 'string' ? parseFloat(raw) : raw;
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    // หลังบ้านส่งมาได้ทั้ง 0–1 และ 0–100
    return Math.max(0, Math.min(100, Math.round(value <= 1 ? value * 100 : value)));
  }

  /**
   * ความมั่นใจแบบ 0–1 ตามที่หลังบ้านใช้จริง (ตัดที่ 0.85 แล้วเก็บเป็นทศนิยม 3 ตำแหน่ง)
   *
   * ห้ามส่ง toPercent() ขึ้นไปแทน — 92% จะกลายเป็น 92 ซึ่งผ่านด่านทุกใบ
   * ส่วนการปัดเศษของ toPercent ก็ทำให้ 0.849 กับ 0.854 กลายเป็นเลขเดียวกันคนละฝั่งเส้น
   */
  private toRawConfidence(raw: unknown): number | null {
    const value = typeof raw === 'string' ? parseFloat(raw) : raw;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;

    return Math.min(1, value > 1 ? value / 100 : value);
  }

  // ==========================================
  // ฝากใบที่ติดด่านไว้ให้ผู้ดูแลตรวจ
  // ==========================================

  /** แถวที่กำลังส่งเข้าคิว — กันกดซ้ำระหว่างรออัปโหลดรูป */
  sendingReview: ScanRow | null = null;

  /**
   * ควรมีปุ่ม "ส่งให้ผู้ดูแลตรวจ" ไหม
   *
   * ขึ้นเฉพาะใบที่ **หลังบ้านตีกลับ** เท่านั้น (มี errorCode) ไม่ใช่ทุกใบที่ยังไม่ได้ออกบิล —
   * ปุ่มที่ขึ้นตลอดจะกลายเป็นทางลัดให้โยนงานทั้งกองไปให้คนอื่น ทั้งที่ส่วนใหญ่กดออกบิลได้เลย
   *
   * ต้องมีรูปที่ย่อไว้แล้วด้วย เพราะคิวรับเฉพาะใบที่มีรูป — แถวที่กู้มาจากคิวเก่าไม่มีรูปเหลือ
   */
  canSendToReview(row: ScanRow): boolean {
    return Boolean(row.errorCode) && Boolean(row.photoData) && row.status !== 'saved';
  }

  /**
   * ฝากใบนี้ไว้ในคิวรอตรวจ แทนที่จะกดยืนยันข้ามด่านเอง
   *
   * ═══ ทำไมต้องมีทางเลือกนี้ ═══
   *
   * คนที่ยืนกลางแดดกับมิเตอร์อีกหลายสิบตัวที่ยังไม่ได้จด ไม่ใช่คนที่ควรตัดสินว่า
   * หน่วยน้ำที่พุ่งขึ้นสามเท่านั้นเป็นท่อแตกจริงหรือ AI อ่านผิด เมื่อทางเลือกมีแค่
   * "กดผ่าน" กับ "ทิ้งงานค้างไว้" คนจะกดผ่าน แล้วด่านทั้งหมดก็กลายเป็นพิธีกรรม
   *
   * ส่งบ้านที่เลือกไว้กับรหัสด่านไปด้วย คนตรวจจะได้เปิดมาเจอทั้งเหตุผลและบ้าน
   * ไม่ต้องไล่หาใหม่ว่ารูปนี้ของใครและมันติดอะไร
   */
  sendToReview(row: ScanRow): void {
    if (this.isBusy || this.sendingReview || !this.canSendToReview(row)) return;

    this.sendingReview = row;
    this.cdr.detectChanges();

    this.unassignedService
      .create({
        meter_photo: row.photoData!,
        villages_id: this.villagesId ?? undefined,
        members_id: row.memberId ?? undefined,
        blocked_code: row.errorCode ?? undefined,
        blocked_reason: row.error ?? undefined,
        meter_unit: row.unit ?? undefined,
        meter_digits: row.meterDigits ?? undefined,
        read_confidence: row.ocrConfidence ?? undefined,
        latitude: row.latitude ?? undefined,
        longitude: row.longitude ?? undefined,
        captured_at: row.capturedAt?.toISOString(),
        create_by: this.auth.admin()?.id
      })
      .subscribe({
        next: () => {
          this.sendingReview = null;
          // ออกจากกองไปแล้ว — ปล่อยแถวค้างไว้จะทำให้คนกดออกบิลซ้ำอีกทางหนึ่ง
          this.releasePreview(row);
          this.rows = this.rows.filter((r) => r !== row);
          this.persist();
          this.cdr.detectChanges();
          toast.success('ส่งให้ผู้ดูแลตรวจสอบแล้ว — ดูได้ที่หน้า "ภาพที่รอตรวจสอบ"', {
            id: 'batch-review'
          });
        },
        error: (err) => {
          this.sendingReview = null;
          this.cdr.detectChanges();
          toast.error(extractErrorMessage(err, 'ส่งเข้าคิวไม่สำเร็จ กรุณาลองใหม่อีกครั้ง'), {
            id: 'batch-review'
          });
        }
      });
  }

  // ==========================================
  // ครอปเฉพาะช่องตัวเลขแล้วอ่านใหม่ทีละรูป
  // ==========================================

  /**
   * โหมดกองส่งรูป "เต็มใบ" ไปให้ AI ซึ่งต้องหาหน้าปัดในภาพเองก่อนถึงจะอ่านเลขได้
   * รูปที่ถ่ายไกล ถ่ายเอียง หรือมีของอื่นในเฟรมจึงพลาดง่ายกว่าโหมดทีละหลังที่คน
   * ครอบกรอบให้ตั้งแต่แรก — ปุ่มนี้คือทางกลับไปใช้วิธีที่แม่นกว่า เฉพาะใบที่อ่านมาไม่ดี
   */
  cropRow: ScanRow | null = null;
  isRereading = false;

  /** ควรชวนให้ครอปอ่านใหม่ไหม — อ่านไม่ออก หรืออ่านออกแบบไม่ค่อยมั่นใจ */
  shouldReread(row: ScanRow): boolean {
    if (row.status === 'saved' || !row.file) return false;
    if (row.status === 'read_failed') return true;
    return row.confidence !== null && row.confidence < this.trustedConfidence;
  }

  openCrop(row: ScanRow): void {
    // แถวที่กู้มาจากคิวเก่าไม่มีตัวรูปแล้ว ครอปไม่ได้
    if (this.isBusy || !row.file) return;
    this.cropRow = row;
  }

  closeCrop(): void {
    if (this.isRereading) return;
    this.cropRow = null;
  }

  /**
   * ส่งเฉพาะกรอบที่ครอปกลับไปอ่านใหม่ผ่าน /bills/scan-batch เดิม (ส่งไปใบเดียว)
   *
   * ไม่ใช้ /meter-readings/ocr-upload ที่อ่านเลขอย่างเดียว เพราะการจับคู่บ้านคิดจาก
   * เลขมิเตอร์ พออ่านเลขได้ใหม่ บ้านที่เคยเสนอไว้จากเลขตัวเก่าก็ต้องคิดใหม่ทั้งชุด
   * ไม่งั้นจะได้เลขถูกแต่บ้านผิด ซึ่งมองไม่ออกด้วยตาเพราะทุกอย่างดูเรียบร้อยดี
   */
  rereadCropped(crop: MeterCropResult): void {
    const row = this.cropRow;
    if (!row || this.isRereading) return;

    const billing = this.selectedBilling;
    const form = new FormData();
    form.append('files', crop.blob, row.fileName);
    form.append('billing_month', billing.month);
    form.append('billing_year', billing.year);
    if (this.villagesId) form.append('villages_id', String(this.villagesId));

    this.isRereading = true;
    this.cdr.detectChanges();

    this.meterReadingService.scanBatch(form).subscribe({
      next: async (res: any) => {
        this.isRereading = false;

        const results = Array.isArray(res?.results) ? res.results : [];
        // อ่านรอบนี้ยังไม่ออก → ปล่อยแถวไว้ตามเดิม ผลเก่า (บ้านที่เคยจับคู่ได้) จะได้ไม่ถูกล้างทิ้ง
        // แล้วเปิดกล่องค้างไว้ให้ลากกรอบใหม่ต่อได้เลย
        if (this.toUnit(results[0]?.reading?.meter_unit) === null) {
          this.cdr.detectChanges();
          toast.error('ระบบยังอ่านตัวเลขไม่ได้ กรุณาครอบตัดให้เหลือเฉพาะแถวตัวเลขแล้วกดอ่านใหม่อีกครั้ง', { id: 'batch-reread' });
          return;
        }

        const before = row.unit;
        // ส่งไปใบเดียว ผลจึงต้องเป็นของแถวนี้เสมอ ไม่ต้องเชื่อ index ที่หลังบ้านคืนมา
        this.applyResults([row], [{ ...results[0], index: 0 }]);
        row.croppedRead = true;
        // เลขเปลี่ยนแล้ว คำยืนยันที่คนกดให้เลขตัวเก่า (หน่วยสูงผิดปกติ / จำนวนหลักเปลี่ยน /
        // อ่านไม่ชัด ฯลฯ) ใช้ต่อไม่ได้ ต้องปล่อยให้ด่านของหลังบ้านตรวจเลขใหม่อีกรอบ ไม่ใช่ข้ามไปเลย
        if (row.unit !== before) this.clearConfirms(row);
        this.cropRow = null;
        this.persist();
        this.cdr.detectChanges();

        toast.success(`อ่านใหม่ได้ตัวเลข ${row.unit}`, { id: 'batch-reread' });

        // เก็บกรอบที่ครอปเป็นรูปของแถวนี้แทนรูปเต็มใบ — เลขบนหน้าปัดชัดกว่ามากในงบไบต์เท่ากัน
        // และเป็นรูปเดียวกับที่ AI อ่านเลขนี้ออกมาจริง ๆ คนที่ย้อนมาตรวจจึงเห็นสิ่งที่ระบบเห็น
        //
        // พิกัดกับวันถ่ายอ่านจากไฟล์ต้นฉบับไปตั้งแต่ตอนเลือกรูปแล้ว (canvas ทิ้ง EXIF ทั้งก้อน)
        // การทับตรงนี้จึงไม่กระทบด่านไหนเลย
        // ใช้ data URL ที่กล่องครอปส่งมาเลย (ย่อ ≤1200 px คุณภาพ 80 มาแล้ว)
        // ไม่ต้องแปลงซ้ำจาก blob ก้อนเดิม ซึ่งได้ผลเท่ากันแต่เสียเวลาเข้ารหัสอีกรอบ
        row.photoData = crop.dataUrl;
        this.persist();
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.isRereading = false;
        console.error('อ่านภาพที่ครอปไม่สำเร็จ:', err);
        this.cdr.detectChanges();
        toast.error(extractErrorMessage(err, 'อ่านเลขไม่สำเร็จ กรุณาลองใหม่อีกครั้ง'), { id: 'batch-reread' });
      }
    });
  }

  // ==========================================
  // ตรวจความพร้อมของแต่ละแถว
  // ==========================================

  get selectedBilling() {
    return this.billingMonths.find((m) => m.key === this.billingKey) ?? this.billingMonths[0];
  }

  memberLabel(id: number | null): string {
    const member = this.members.find((m) => m.id === Number(id));
    return member ? `${member.house_no} — ${member.fname ?? ''} ${member.lname ?? ''}`.trim() : '—';
  }

  dateLabel(value: Date | null): string {
    return this.print.dateLabel(value);
  }

  confidenceLabel(row: ScanRow): string {
    switch (row.matchConfidence) {
      case 'high': return 'มั่นใจสูง';
      case 'medium': return 'ควรตรวจก่อน';
      case 'ambiguous': return 'แยกไม่ออก เลือกด้วยตนเอง';
      case 'none': return 'เดาไม่ได้ เลือกด้วยตนเอง';
      default: return '';
    }
  }

  /**
   * รูปหลายใบที่ชี้บ้านเดียวกันในกองเดียวกัน — 1 บ้านมีบิลได้เดือนละใบเดียว
   * ถ้าปล่อยผ่าน ใบหลังจะไปทับใบหน้าเงียบ ๆ เหลือบิลจากรูปสุดท้ายใบเดียว
   */
  isDuplicate(row: ScanRow): boolean {
    if (!row.memberId) return false;
    return this.rows.some(
      (other) => other !== row && other.status !== 'saved' && other.memberId === row.memberId
    );
  }

  /** ข้อมูลของบ้านที่แถวนี้เลือกอยู่ เท่าที่หลังบ้านส่งมาตอนจับคู่ (ไม่เจอ = คนเลือกเอง) */
  private candidateOf(row: ScanRow): Candidate | null {
    if (!row.memberId) return null;
    return row.candidates.find((c) => Number(c.members_id) === Number(row.memberId)) ?? null;
  }

  /**
   * บ้านหลังนี้มีบิลของรอบนี้อยู่แล้ว — หลังบ้านจะตีกลับถ้าไม่ได้สั่งให้ทับ
   * รู้ตั้งแต่ตอนจับคู่แล้ว จึงบอกก่อนดีกว่าปล่อยให้ยิงไปโดนปฏิเสธทีละใบ
   */
  alreadyBilled(row: ScanRow): boolean {
    return !!this.candidateOf(row)?.already_billed;
  }

  /**
   * หน่วยน้ำรอบนี้พุ่งเกินที่บ้านหลังนี้เคยใช้มาก — เกณฑ์เดียวกับโหมดทีละหลัง
   * (เกิน 3 เท่าและต่างกันตั้งแต่ 30 หน่วย กันเตือนพร่ำเพรื่อกับบ้านที่ใช้น้ำน้อย ๆ)
   *
   * ส่วนใหญ่ไม่ใช่คนใช้น้ำเยอะจริง แต่เป็นอ่านเลขหลักเกิน หรือจับคู่ผิดบ้าน
   */
  abnormalUsage(row: ScanRow): { usage: number; average: number } | null {
    const candidate = this.candidateOf(row);
    const average = Number(candidate?.average_usage);
    const usage = Number(this.liveUsage(row) ?? candidate?.usage_unit);
    if (!Number.isFinite(average) || !Number.isFinite(usage) || average <= 0) return null;

    return usage > average * 3 && usage - average >= 30 ? { usage, average } : null;
  }

  // ==========================================
  // เทียบกับเลขเดือนที่แล้ว — ด่านที่ทำงานแทน GPS ตอนมิเตอร์ติดกันเป็นแถว
  // ==========================================

  /**
   * เลขตั้งต้นของบ้านที่แถวนี้เลือกอยู่ (หลังบ้านส่งมาพร้อมตัวเลือกบ้านตอนจับคู่)
   *
   * มิเตอร์ทาวน์โฮมห่างกัน 30 ซม. — GPS ที่คลาดเคลื่อน 5–20 ม. ชี้ขาดไม่ได้แน่นอน
   * แต่ **เลขสะสมของแต่ละหลังต่างกันมาก** เลขเดือนที่แล้วจึงเป็นสิ่งเดียวที่เจ้าหน้าที่
   * กวาดตาเทียบกับหน้าปัดตรงหน้าแล้วรู้ทันทีว่ากำลังจดมิเตอร์ของบ้านหลังไหนอยู่
   */
  previousUnit(row: ScanRow): number | null {
    const raw = this.candidateOf(row)?.previous_unit;
    // Number(null) = 0 — ต้องกันก่อน ไม่งั้น "หลังบ้านไม่ได้ส่งเลขตั้งต้นมา" จะกลายเป็น
    // "เลขตั้งต้น 0" แล้วหน่วยของรอบนี้พุ่งเท่ากับเลขสะสมทั้งก้อน
    // (ส่วน 0 จริง ๆ มีได้ คือบ้านที่เพิ่งลงทะเบียนแล้วยังไม่เคยจด จึงต้องแยกจาก null)
    if (raw === null || raw === undefined || raw === ('' as unknown)) return null;

    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }

  /**
   * หน่วยน้ำจาก **เลขที่กรอกอยู่ตอนนี้**
   *
   * ไม่ใช้ `candidate.usage_unit` ตรง ๆ เพราะค่านั้นหลังบ้านคิดจากเลขที่ AI อ่านมาตอนจับคู่
   * พอคนแก้เลขในช่อง หรือกดครอปแล้วอ่านใหม่ ค่าเดิมก็ค้างอยู่ที่เลขตัวเก่าทันที
   */
  liveUsage(row: ScanRow): number | null {
    const previous = this.previousUnit(row);
    const unit = Number(row.unit);
    if (previous === null || !Number.isFinite(unit)) return null;

    return unit - previous;
  }

  /**
   * ผลตรวจเลขที่กรอก เทียบกับเลขเดือนที่แล้วของบ้านที่เลือกอยู่
   *
   *  - `error` เลขน้อยกว่าเลขตั้งต้น = มิเตอร์เดินถอยหลัง ซึ่งไม่เกิดขึ้นจริง
   *    เกือบทุกครั้งคือไปอ่านหน้าปัดของหลังข้าง ๆ ที่เลขน้อยกว่ามา (หลังบ้านบล็อกอยู่แล้ว
   *    แต่รู้ตอนยิงคือสายไป — เจ้าหน้าที่เดินจากจุดนั้นไปแล้ว)
   *  - `warn` หน่วยพุ่งเกิน 1.5 เท่าของค่าเฉลี่ย = สัญญาณเดียวกันในทางกลับกัน
   *    (ไปอ่านหน้าปัดหลังข้าง ๆ ที่เลขเยอะกว่า) แต่ยังเป็นการใช้น้ำจริงได้ จึงแค่เตือน
   *
   * เกิน 3 เท่าปล่อยให้เป็นหน้าที่ของ abnormalUsage() ต่อ — ข้อความแรงกว่าและกัน
   * การออกบิลอัตโนมัติด้วย ตรงนี้จึงหยุดที่ 3 เท่าเพื่อไม่ให้ขึ้นซ้อนกันสองข้อความ
   */
  unitCheck(row: ScanRow): { level: 'error' | 'warn'; message: string } | null {
    const previous = this.previousUnit(row);
    const usage = this.liveUsage(row);
    if (previous === null || usage === null) return null;

    if (usage < 0) {
      return {
        level: 'error',
        message: `เลขนี้น้อยกว่าเลขเดือนที่แล้วของบ้านหลังนี้ (${previous}) มิเตอร์ไม่เดินถอยหลัง — ` +
          'ตรวจว่าอ่านหน้าปัดของหลังข้าง ๆ มาหรือไม่'
      };
    }

    const average = Number(this.candidateOf(row)?.average_usage);
    if (!Number.isFinite(average) || average <= 0) return null;

    // บ้านที่ใช้น้ำน้อยมาก (เฉลี่ย 4 หน่วย) ขยับนิดเดียวก็เกิน 1.5 เท่าแล้ว
    // ต้องต่างกันพอสมควรด้วยถึงจะเตือน ไม่งั้นเตือนแทบทุกแถวจนคนเลิกอ่าน
    const overshoot = usage > average * 1.5 && usage - average >= 10;
    if (!overshoot || usage > average * 3) return null;

    return {
      level: 'warn',
      message: `รอบนี้ใช้ ${usage} หน่วย มากกว่าที่บ้านหลังนี้เคยใช้ (เฉลี่ย ${Math.round(average)}) ` +
        'เทียบเลขกับหน้าปัดอีกครั้งก่อนออกบิล'
    };
  }

  // ==========================================
  // เปลี่ยนมิเตอร์ใหม่ — ทางเดียวที่เลขต่ำกว่าเดือนก่อนแล้วยังออกบิลได้
  // ==========================================

  /**
   * แถวนี้ติดด่าน "เลขน้อยกว่าเลขตั้งต้น" อยู่ และยังไม่มีใครยืนยัน
   *
   * เกือบทุกครั้งคือไปอ่านหน้าปัดของหลังข้าง ๆ มา — แต่ "เปลี่ยนมิเตอร์ใหม่" ก็ให้เลขแบบนี้
   * เหมือนกัน ถ้าไม่มีทางยืนยัน บ้านที่เพิ่งเปลี่ยนมิเตอร์จะออกบิลจากหน้านี้ไม่ได้เลยทั้งรอบ
   *
   * รับทั้งด่านที่ตรวจในหน้าเว็บ (unitCheck) และที่ตีกลับมาตอนถามเลขตั้งต้นก่อนยิง (saveNext)
   */
  meterResetPending(row: ScanRow): boolean {
    if (row.status === 'saved' || row.confirmMeterReset) return false;
    if (this.unitCheck(row)?.level === 'error') return true;

    return row.errorCode === 'UNIT_BELOW_PREVIOUS' || /น้อยกว่าเลขตั้งต้น/.test(row.error ?? '');
  }

  /**
   * กรอกเลขปิดของมิเตอร์เก่าครบและสมเหตุสมผลแล้วหรือยัง
   *
   * เลขปิดต้องไม่ต่ำกว่าเลขตั้งต้น (มิเตอร์ตัวเก่าเดินต่อจากรอบที่แล้วมาจนถึงวันถอด)
   * ต่ำกว่านั้นแปลว่ากรอกมั่วหรือหยิบเลขผิดตัว ซึ่งจะทำให้หน่วยของรอบนี้ติดลบต่อไปอีก
   */
  meterResetReady(row: ScanRow): boolean {
    const final = Number(row.oldMeterFinalUnit);
    if (!Number.isFinite(final) || final < 0) return false;

    const previous = this.previousUnit(row);
    return previous === null || final >= previous;
  }

  /** ยืนยันว่าเปลี่ยนมิเตอร์ใหม่จริง — ธงกับเลขปิดจะถูกส่งไปด้วยกันตอนกดออกบิล */
  confirmMeterReset(row: ScanRow): void {
    if (this.isBusy || !this.meterResetReady(row)) return;

    row.confirmMeterReset = true;
    row.oldMeterFinalUnit = Number(row.oldMeterFinalUnit);
    row.error = null;
    row.errorCode = null;
    if (row.status === 'save_failed') row.status = 'ready';
    this.persist();
  }

  blockingIssue(row: ScanRow): string | null {
    if (row.status === 'saved') return null;
    if (!row.memberId) return 'ยังไม่รู้ว่าเป็นบ้านหลังไหน กรุณาเลือกด้วยตนเอง';
    if (row.unit === null) return 'ยังไม่มีเลขมิเตอร์ กรุณากรอกด้วยตนเอง';
    if (row.unit < 0) return 'เลขมิเตอร์ติดลบไม่ได้';
    // เลขน้อยกว่าเลขเดือนที่แล้ว — หลังบ้านตีกลับอยู่แล้วตอนยิง (ดู saveNext) กันตั้งแต่ตรงนี้
    // เพื่อให้เห็นตอนยังยืนอยู่หน้ามิเตอร์ ไม่ใช่ตอนกดออกบิลทั้งกองแล้วเดินกลับมาไม่ได้
    const check = this.unitCheck(row);
    if (check?.level === 'error' && !row.confirmMeterReset) return check.message;
    // AI อ่านไม่ชัดพอ และเลขในช่องยังเป็นเลขของ AI อยู่ = ยังไม่มีใครเทียบกับหน้าปัดเลย
    // ปล่อยผ่านทันทีที่คนพิมพ์เลขเองทับ เพราะตอนนั้นเลขมาจากตาคน ไม่ใช่คะแนนของโมเดล
    const unreadable = this.unreadableIssue(row);
    if (unreadable) return unreadable;
    // อ่านได้ไม่ถึงเกณฑ์ แต่ยังไม่ถึงขั้นห้ามออกบิล — ให้คนติ๊กยืนยันว่าเทียบหน้าปัดแล้ว
    if (this.needsStaffVerify(row) && !row.verifiedByStaff) {
      return 'กรุณาเทียบตัวเลขกับหน้าปัดในภาพ แล้วติ๊กยืนยันก่อนออกบิล';
    }
    if (this.isDuplicate(row)) return 'ซ้ำกับอีกภาพที่เป็นบ้านเดียวกัน';
    // มิเตอร์ที่ติดกันเป็นกลุ่ม: ออกบิลข้ามลำดับ = ไม่มีอะไรยืนยันได้เลยว่าเลขนี้มาจากตัวไหน
    // (พิกัดใช้ไม่ได้ในระยะ 30 ซม. — ดู clusterLockMessage) จึงต้องกันตั้งแต่ก่อนยิง
    const clusterLock = this.clusterLockMessage(this.memberById(row.memberId));
    if (clusterLock) return clusterLock;
    // กรอกเลขเองแล้วไม่มีรูป = ไม่เหลืออะไรให้ตรวจย้อนหลังเลยแม้แต่ชิ้นเดียว
    // หลังบ้านบล็อกตายอยู่แล้ว (ไม่มีปุ่มยืนยันให้กด) กันตั้งแต่ตรงนี้ดีกว่าปล่อยให้
    // ยิงไปทั้งคิวแล้วตกกลับมาทีละใบพร้อมข้อความที่คนอ่านตอนนั้นแก้อะไรไม่ได้แล้ว
    //
    // ⚠️ ยกเว้นแถวสถานะ 'unknown' (ค้างตอนกำลังยิงรอบก่อน — ไฟดับ/เน็ตหลุด)
    //    แถวพวกนี้ยังไม่รู้ว่าบิลออกไปแล้วหรือยัง และ client_uuid ทำให้การกดซ้ำ
    //    ให้คำตอบนั้นพอดี: เคยออกแล้วจะได้บิลใบเดิมกลับมา ไม่เคยออกจะโดนหลังบ้าน
    //    ตีกลับ ซึ่งคือสิ่งที่คนกดอยากรู้ การบล็อกไว้เฉย ๆ ทำให้ไม่มีทางรู้เลย
    if (row.status !== 'unknown' && this.entryMethod(row) !== 'ocr' && !row.photoData) {
      return 'เลขนี้กรอกด้วยตนเอง จึงต้องมีภาพหน้าปัดแนบไปด้วยเสมอ — แถวนี้ไม่มีภาพแล้ว กรุณาถ่ายใหม่';
    }
    // เวลาถ่ายเป็นอนาคตแปลว่านาฬิกาของเครื่องที่ถ่ายตั้งไม่ตรง หลังบ้านบล็อกตาย
    // เผื่อ 5 นาทีเท่ากัน เพราะนาฬิกามือถือกับ server คลาดกันเป็นวินาทีเป็นปกติ
    if (row.capturedAt && row.capturedAt.getTime() > Date.now() + 5 * 60 * 1000) {
      return 'เวลาถ่ายของภาพนี้เป็นเวลาในอนาคต กรุณาตั้งนาฬิกาของเครื่องที่ถ่ายให้ตรงแล้วถ่ายใหม่';
    }
    if (!this.replaceExisting && this.alreadyBilled(row)) {
      return 'บ้านหลังนี้มีบิลของรอบนี้อยู่แล้ว ถ้าจะออกใหม่ให้ติ๊ก "ลบใบเดิมแล้วออกใหม่" ด้านล่าง';
    }
    return null;
  }

  /**
   * ด่านความชัดของเลข — null = ผ่าน
   *
   * เทียบ row.unit กับ row.ocrUnit ไม่ใช่ดูแค่คะแนน: คะแนนเป็นของ "เลขที่ AI อ่าน"
   * ไม่ใช่ของ "เลขที่จะถูกส่งขึ้นไป" คนที่แก้เลขเองแล้วยังโดนบล็อกด้วยคะแนนของเลขตัวเก่า
   * คือทางตัน (เงื่อนไขเดียวกับ confidenceToSend ที่ไม่ส่งคะแนนขึ้นไปเมื่อคนแก้เลขแล้ว)
   */
  private unreadableIssue(row: ScanRow): string | null {
    if (row.confidence === null) return null;
    if (row.confidence >= this.minBillConfidence) return null;
    // เลขในช่องไม่ใช่ของ AI แล้ว — มีคนอ่านหน้าปัดมาเอง คะแนนของ AI หมดความหมาย
    if (row.ocrUnit === null || row.unit !== row.ocrUnit) return null;

    return (
      `ระบบอ่านตัวเลขได้ไม่ชัดเจนพอ (${row.confidence}% ต่ำกว่าเกณฑ์ ${this.minBillConfidence}%) ` +
      'จึงออกบิลด้วยตัวเลขนี้ไม่ได้ — กรุณาตรวจสอบจากภาพถ่ายแล้วบันทึกตัวเลขด้วยตนเอง หรือกด "ครอบตัดเฉพาะช่องตัวเลขแล้วอ่านใหม่"'
    );
  }

  /**
   * ใบนี้ต้องให้เจ้าหน้าที่ติ๊กยืนยันก่อนออกบิลไหม
   *
   * เกณฑ์มาจากการทดลองภาคสนาม ไม่ใช่ความรู้สึก — ภาพที่ค่าความเชื่อมั่นต่ำกว่า 85%
   * อ่านถูกแค่ 30.5% และภาพที่ระบบไม่ให้ค่าเลยอ่านถูก 0% สองกลุ่มนี้จึงต้องมีคนดู
   * ก่อนเสมอ (ดู OCR_ACCURACY_BY_CONFIDENCE)
   *
   * ⚠️ พอคนพิมพ์เลขเองทับ ตัวเลขก็มาจากตาคนแล้ว ด่านนี้ปล่อยผ่านทันที — เงื่อนไข
   *    เดียวกับ unreadableIssue() ไม่งั้นคนที่แก้เลขให้ถูกแล้วยังโดนบังคับติ๊กอีก
   *    ทั้งที่ไม่มีอะไรให้ยืนยันเพิ่ม
   */
  needsStaffVerify(row: ScanRow): boolean {
    if (row.status === 'saved' || row.status === 'unknown') return false;
    // ไม่มีรูปแล้วก็ไม่มีอะไรให้เทียบ (แถวที่กู้มาจากคิวเก่า) — ด่าน needsRetake คุมอยู่แล้ว
    if (!this.hasPhoto(row)) return false;
    // ระบบไม่ได้อ่านเลขให้เลย = เลขในช่องมาจากคนอยู่แล้วตั้งแต่ต้น ไม่มีอะไรให้ยืนยันเพิ่ม
    if (row.ocrUnit === null) return false;
    // เลขในช่องไม่ใช่ของระบบแล้ว = มีคนอ่านหน้าปัดมาเอง
    if (row.unit !== row.ocrUnit) return false;

    // confidence === null ทั้งที่ระบบอ่านเลขมาให้ = กลุ่มที่การทดลองวัดได้ 0% (อ่านถูก 0 จาก 125 ภาพ)
    return row.confidence === null || row.confidence < this.trustedConfidence;
  }

  /**
   * ความแม่นยำที่วัดได้จริงของภาพกลุ่มเดียวกับใบนี้ — บอกให้คนรู้ว่าควรเชื่อแค่ไหน
   * ก่อนจะติ๊กยืนยัน ไม่ใช่ให้ติ๊กผ่าน ๆ เพราะเห็นแค่เปอร์เซ็นต์ความเชื่อมั่นลอย ๆ
   */
  expectedAccuracyPercent(row: ScanRow): number {
    if (row.confidence === null) {
      return Math.round(OCR_ACCURACY_BY_CONFIDENCE.withoutConfidence * 100);
    }
    if (row.confidence >= this.trustedConfidence) {
      return Math.round(OCR_ACCURACY_BY_CONFIDENCE.atOrAboveThreshold * 100);
    }
    return Math.round(OCR_ACCURACY_BY_CONFIDENCE.belowThreshold * 100);
  }

  /** วิธีถ่ายที่การทดลองชี้ว่าช่วยให้อ่านแม่นขึ้น เรียงตามน้ำหนักของผล */
  readonly captureTips = CAPTURE_TIPS;

  /** เรื่องที่ควรรู้แต่ไม่ถึงกับห้ามบันทึก (รวมคำเตือนที่หลังบ้านส่งมาด้วย) */
  notes(row: ScanRow): string[] {
    const notes = [...row.warnings];
    if (!row.file) notes.push('แถวที่กู้มาจากคิวเก่า ไม่มีภาพให้เทียบแล้ว');
    if (row.brokenImage) notes.push('เปิดภาพนี้ไม่ขึ้น เทียบเลขกับหน้าปัดด้วยตาไม่ได้');
    if (row.file && row.file.size > 12 * 1024 * 1024) notes.push('ไฟล์มีขนาดใหญ่มาก อาจส่งเข้าระบบช้าหรือไม่สำเร็จ');
    if (row.status === 'unknown') {
      notes.push('ค้างอยู่ตอนออกบิลรอบก่อน กดออกบิลซ้ำได้ ถ้ามีบิลอยู่แล้วระบบจะบอกเอง');
    }
    if (row.croppedRead) notes.push('ตัวเลขนี้มาจากการครอบตัดเฉพาะช่องตัวเลขแล้วอ่านใหม่');
    if (row.confirmMeterReset) {
      notes.push(
        `ยืนยันแล้วว่าเปลี่ยนมิเตอร์ใหม่ เลขปิดของตัวเก่าคือ ${row.oldMeterFinalUnit} — ` +
          'ใบนี้ระบบจะไม่ออกบิลให้อัตโนมัติ ต้องกดออกบิลเอง'
      );
    }

    // วันถ่ายผิดรอบ = ไม่ใช่แค่วันบนบิลเพี้ยน แต่หน่วยน้ำของรอบถัดไปจะเพี้ยนตามไปด้วย
    // เพราะรอบถัดไปนับจากวันจดครั้งนี้ และรูปหลงกองมามักแปลว่าหยิบรูปเก่ามาผิดใบ
    if (this.isOutsideBillingMonth(row)) {
      notes.push(
        `ภาพนี้ถ่ายรอบ ${this.suggestedBillingLabel(row)} ซึ่งคนละเดือนกับรอบบิลที่เลือกไว้ ` +
          'ถ้าตั้งใจออกย้อนหลังก็ผ่านได้ แต่ระบบจะไม่ออกบิลให้อัตโนมัติใบนี้'
      );
    }
    if (row.capturedAt && row.capturedAt.getTime() > Date.now()) {
      notes.push('วันถ่ายในภาพเป็นวันในอนาคต — นาฬิกาในกล้องน่าจะตั้งไม่ตรง');
    }

    // หน่วยพุ่งแรงมักไม่ใช่คนใช้น้ำเยอะ แต่เป็นอ่านหลักเกินหรือจับคู่ผิดบ้าน
    // ต้องเห็นก่อนกดออกบิล ไม่ใช่ไปรู้ตอนโดนหลังบ้านตีกลับทีละใบ
    const jump = this.abnormalUsage(row);
    if (jump) {
      notes.push(
        `หน่วยรอบนี้ ${jump.usage} สูงกว่าที่บ้านหลังนี้เคยใช้ (เฉลี่ย ${Math.round(jump.average)}) มาก ` +
          'เทียบเลขกับหน้าปัดอีกครั้งก่อนออกบิล'
      );
    }
    if (this.replaceExisting && this.alreadyBilled(row)) {
      notes.push('บ้านหลังนี้มีบิลของรอบนี้อยู่แล้ว ใบเดิมจะถูกลบทิ้งแล้วออกใหม่');
    }

    // ไม่มีรูปแล้วห้ามพูดถึงเปอร์เซ็นต์ที่ AI เคยอ่านได้เลย (ดู showConfidence)
    if (this.showConfidence(row) && (row.confidence ?? 100) < this.trustedConfidence) {
      notes.push(`ระบบอ่านตัวเลขได้ไม่ชัดเจน (${row.confidence}%) การครอบตัดเฉพาะช่องตัวเลขแล้วอ่านใหม่จะแม่นยำขึ้น`);
    }
    return notes;
  }

  /**
   * ระยะจากจุดที่ถ่ายรูป ถึงมิเตอร์ของบ้านที่แถวนี้เลือกอยู่ — null เมื่อฝั่งใดไม่มีพิกัด
   * เป็นตัวชี้ขาดของการออกบิลอัตโนมัติ และเป็นตัวเตือนเวลาเลือกบ้านไกลจากจุดถ่าย
   */
  distanceToSelected(row: ScanRow): number | null {
    if (row.latitude === null || row.longitude === null || !row.memberId) return null;

    const member = this.members.find((m) => m.id === Number(row.memberId));
    const coords = toCoords(member?.latitude, member?.longitude);
    if (!coords) return null;

    return distanceMeters({ lat: row.latitude, lng: row.longitude }, coords);
  }

  /**
   * พิกัดในรูปยืนยันได้ว่าเป็นบ้านหลังที่เลือกจริง (ยืนถ่ายอยู่หน้ามิเตอร์ของหลังนั้น)
   *
   * ใกล้อย่างเดียวไม่พอ — บ้านที่มิเตอร์ติดกันเป็นแถว (ตึกแถว/บ้านแฝด) จะเข้าเกณฑ์ 25 ม.
   * พร้อมกันหลายหลัง แล้วระบบจะออกบิลให้เองโดยเลือกหลังที่ใกล้กว่าแค่ไม่กี่เมตร ซึ่งเป็น
   * ระยะที่ GPS มือถือเพี้ยนได้อยู่แล้ว ต้องทิ้งห่างหลังรองพอสมควรถึงจะเรียกว่ายืนยันได้
   */
  isConfirmedByCoords(row: ScanRow): boolean {
    const meters = this.distanceToSelected(row);
    return meters !== null && meters <= this.confirmMeters && !this.hasCloseRival(row);
  }

  // ==========================================
  // มิเตอร์ที่อยู่ใกล้กันจน GPS แยกบ้านไม่ออก
  // ==========================================

  /** ระยะที่หยิบบ้านมาเป็นตัวเลือกให้กด — กว้างกว่าระยะยืนยัน เพราะพิกัดที่จดไว้ก็เพี้ยนได้ */
  private readonly nearbyMeters = 60;

  /** ระยะที่หลังรองต้องห่างกว่าหลังที่เลือก ถึงจะถือว่า "คนละบ้านกันชัด ๆ" */
  private readonly rivalMarginMeters = 15;

  /** เลือกให้กดสูงสุด 3 หลัง — มากกว่านี้กลายเป็นลิสต์ที่ต้องอ่าน ซึ่ง dropdown ทำอยู่แล้ว */
  private readonly maxNearby = 3;

  /**
   * บ้านที่อยู่ใกล้จุดถ่ายรูปใบนี้ — คิดใหม่เมื่อพิกัด/รายชื่อบ้าน/ผลอ่านเลขเปลี่ยน
   * เก็บไว้ที่แถวแทนที่จะคำนวณสดใน template เพราะ getter ใน @for จะถูกเรียกซ้ำทุกรอบ
   * change detection คูณจำนวนบ้านทั้งหมู่บ้าน
   *
   * ⚠️ **หลังไหนได้เข้ารอบ ตัดจากระยะทางล้วน ๆ เหมือนเดิม** ห้ามเอาเลขมิเตอร์มาคัดออก
   *    ตรงนี้ — hasCloseRival() อ่านจากลิสต์นี้เป็นด่านกันการออกบิลเอง ถ้าหลังที่ใกล้พอ ๆ กัน
   *    หลุดออกไปเพราะ "เลขไม่เข้า" ด่านจะเงียบแล้วระบบจะออกบิลให้เองทั้งที่ GPS ยังชี้ไม่ขาด
   *    เลขมิเตอร์มีสิทธิ์แค่ "จัดลำดับ" กับ "ติดป้าย" เท่านั้น
   */
  private refreshNearby(row: ScanRow): void {
    if (row.latitude === null || row.longitude === null) {
      row.nearby = [];
      return;
    }

    const photo = { lat: row.latitude, lng: row.longitude };
    row.nearby = this.matchableMembers
      .map((member): NearbyChoice | null => {
        const coords = toCoords(member?.latitude, member?.longitude);
        if (!coords) return null;

        // หลังบ้านส่งเลขตั้งต้น/หน่วยเฉลี่ยของทุกหลังที่เข้าเกณฑ์มาพร้อมผลอ่านเลขอยู่แล้ว
        // หยิบจากตรงนี้ก่อนเสมอ จะได้ไม่ต้องยิงถามเลขเดือนที่แล้วซ้ำทีละหลัง
        const candidate = this.candidateFor(row, member?.id);

        return {
          member,
          meters: distanceMeters(photo, coords),
          takenBySeq: this.takenBySeq(row, member?.id),
          previousUnit: candidate ? this.toNumberOrNull(candidate.previous_unit) : this.cachedPreviousUnit(member?.id),
          averageUsage: candidate ? this.toNumberOrNull(candidate.average_usage) : null,
          meterFits: row.candidates.length === 0 ? null : candidate !== null,
          score: candidate ? this.toNumberOrNull(candidate.score) : null,
          spreadM: candidate ? this.toNumberOrNull(candidate.spread_m) : null,
          sideLabel: null,
          sideRef: null,
          sideCertain: false
        };
      })
      .filter((near): near is NearbyChoice => near !== null && near.meters <= this.nearbyMeters)
      .sort((a, b) => a.meters - b.meters)
      .slice(0, this.maxNearby)
      .sort((a, b) => this.compareNearby(a, b));

    this.applySides(row);
    this.loadNearbyPreviousUnits(row);
  }

  /**
   * ติดป้าย "อยู่ทางไหนของหลังอ้างอิง" ให้ปุ่มที่เหลือ โดยยึดปุ่มแรกเป็นหลัก
   *
   * ทิศนี้มาจาก**หมุดสองอันที่จดไว้** ไม่ได้มาจากพิกัดในรูป จึงไม่แกว่งตามสัญญาณตอนถ่าย
   * — คนที่ยืนอยู่หน้ากำแพงเทียบกับของจริงตรงหน้าได้ทันทีว่าตัวที่ถ่ายอยู่ทางซ้ายหรือขวา
   *
   * เกณฑ์ว่า "ห่างพอจะเชื่อทิศได้ไหม" คิดจากความแม่นของสองหลังนั้นเอง (sideFloorFor)
   * ไม่ใช่ค่าตายตัว — บ้านที่พิกัดกระจาย 10 ม. กับบ้านที่กระจาย 2 ม. ต้องใช้คนละเกณฑ์
   * ป้ายจึงขึ้นเฉพาะคู่ที่เชื่อได้จริง และเงียบไปเองสำหรับคู่ที่ข้อมูลยังไม่พอ
   *
   * ⚠️ กลุ่มมิเตอร์ที่ติดกันไม่ติดป้ายเลย (คงกฎเดิมทั้งระบบ) — หมุดห่างกัน 30 ซม.
   *    ทิศที่ได้เป็นความเพี้ยนตอนลงทะเบียนล้วน ๆ ตัวที่ตอบซ้าย/ขวาในกลุ่มได้จริงคือ
   *    positionLabel() ที่อ่านจาก sequence_index ซึ่งขึ้นบนปุ่มอยู่แล้ว
   */
  private applySides(row: ScanRow): void {
    const [reference, ...rest] = row.nearby;
    if (!reference || !rest.length) return;

    const from = toCoords(reference.member?.latitude, reference.member?.longitude);
    if (!from || this.clusterMembers(reference.member).length) return;

    for (const near of rest) {
      if (this.clusterMembers(near.member).length) continue;

      const to = toCoords(near.member?.latitude, near.member?.longitude);
      if (!to) continue;

      // ตอบทุกครั้งที่หมุดไม่ทับกันสนิท (floor 0) แล้วค่อยบอกแยกว่าคำตอบนั้นยืนยันได้ไหม
      // — เจ้าของระบบเลือกให้จอ "ตอบเสมอ" ดีกว่าเงียบ แต่ต้องไม่กลบว่าอันไหนเป็นการเดา
      near.sideLabel = sideOf(from, to, 0);
      near.sideRef = near.sideLabel === null ? null : String(reference.member?.house_no ?? '');
      near.sideCertain =
        near.sideLabel !== null &&
        distanceMeters(from, to) >= sideFloorFor(reference.spreadM, near.spreadM);
    }
  }

  /** ตัวเลือกที่หลังบ้านเสนอมาสำหรับบ้านหลังนี้ — null = ตกด่านเลขมิเตอร์ หรือยังไม่ได้อ่านเลข */
  private candidateFor(row: ScanRow, memberId: unknown): Candidate | null {
    if (memberId === null || memberId === undefined) return null;
    return row.candidates.find((c) => Number(c.members_id) === Number(memberId)) ?? null;
  }

  /** หลังบ้านส่ง decimal มาเป็น string ได้ และ Number(null) = 0 ซึ่งเป็นเลขที่ดูเหมือนจริง */
  private toNumberOrNull(raw: unknown): number | null {
    if (raw === null || raw === undefined) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }

  /**
   * ลำดับปุ่มบนจอ: หลังที่เลขมิเตอร์เข้าเค้ามาก่อน แล้วค่อยเรียงตามระยะ
   *
   * เรียงตามระยะล้วน ๆ ทำให้หลังที่เลขบอกว่าเป็นไปไม่ได้ไปนั่งปุ่มแรกได้เรื่อย ๆ เพราะบังเอิญ
   * GPS เพี้ยนมาทางนั้น — ซึ่งเป็นตำแหน่งที่คนกดโดยไม่อ่านมากที่สุด
   */
  private compareNearby(a: NearbyChoice, b: NearbyChoice): number {
    const rank = (near: NearbyChoice) => (near.meterFits === false ? 1 : 0);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);

    if (a.score !== null && b.score !== null && a.score !== b.score) return b.score - a.score;

    return a.meters - b.meters;
  }

  /**
   * รูปใบอื่นในกองที่เลือกบ้านหลังนี้ไปแล้ว — คืนลำดับรูปนั้น ไม่มีก็ null
   *
   * มีไว้ตัดตัวเลือกที่กดไปก็ติด "ซ้ำในกอง" อยู่ดีออกจากสายตา ในแถวที่ GPS ชี้ขาดไม่ได้
   * ตัวเลือกมักเหลือหลังเดียวที่ยังว่าง คนจึงกดจบในครั้งเดียวแทนที่จะต้องไล่เทียบเอง
   *
   * ⚠️ เป็นแค่การช่วยจัดตัวเลือกบนจอ ห้ามเอาไปเติมบ้านให้แถวนี้เอง — เหตุผลที่ "เหลือ
   *    หลังเดียว" มาจากการที่แถวอื่นเลือกไว้แบบนั้น ถ้าแถวนั้นเลือกผิด แถวนี้จะผิดตาม
   *    เป็นลูกโซ่โดยไม่มีใครทักท้วง คนต้องเป็นคนกดยืนยันเสมอ
   */
  private takenBySeq(row: ScanRow, memberId: unknown): number | null {
    if (memberId === null || memberId === undefined) return null;

    const owner = this.rows.find(
      (other) => other !== row && other.status !== 'saved' && Number(other.memberId) === Number(memberId)
    );
    return owner ? owner.seq : null;
  }

  /**
   * นับตัวเลือกที่ยังกดได้จริงในแถวนี้ — ใช้เลือกข้อความอธิบายเหนือปุ่ม
   * คืนเป็นตัวเลขไม่ใช่ array เพราะถูกเรียกจาก template ทุกรอบ change detection
   * (array ก้อนใหม่ทุกรอบจะทำให้ @for วาดปุ่มใหม่ทั้งแถบโดยไม่จำเป็น)
   */
  freeNearbyCount(row: ScanRow): number {
    return row.nearby.reduce((total, near) => total + (near.takenBySeq === null ? 1 : 0), 0);
  }

  /**
   * หน่วยน้ำที่จะได้ ถ้าแถวนี้เป็นของบ้านหลังนั้นจริง — คิดสดจากเลขที่อยู่ในช่องตอนนี้
   *
   * คิดสดไม่ใช่หยิบ usage_unit ที่หลังบ้านคิดมา เพราะคนแก้เลขในช่องได้ตลอด และเลขที่แก้แล้ว
   * คือเลขที่จะถูกส่งขึ้นไปจริง ถ้าปุ่มยังโชว์ของเก่าอยู่ คนจะเลือกบ้านจากตัวเลขที่ไม่ได้ใช้
   * คืน primitive ไม่ใช่ object เพราะถูกเรียกทุกรอบ change detection (เหมือน freeNearbyCount)
   */
  nearbyUsage(row: ScanRow, near: NearbyChoice): number | null {
    if (near.previousUnit === null || row.unit === null) return null;

    return row.unit - near.previousUnit;
  }

  /**
   * เหตุผลที่เลขมิเตอร์ค้านว่าแถวนี้ไม่ใช่ของบ้านหลังนั้น — null = ไม่มีอะไรค้าน
   *
   * เป็นแค่ป้ายเตือน ปุ่มยังกดได้อยู่ **โดยตั้งใจ** — เลขในช่องยังพิมพ์ผิดได้ และบ้านที่เพิ่ง
   * เปลี่ยนมิเตอร์จะเข้าเงื่อนไข "เดินถอยหลัง" ทั้งที่เป็นหลังที่ถูก การล็อกปุ่มจึงกลายเป็น
   * ทางตันที่ไม่มีทางออกบนจอ ส่วนด่านจริงที่กันบิลผิดอยู่แล้วคือ unitCheck() ตอนกดออกบิล
   */
  nearbyMeterNote(row: ScanRow, near: NearbyChoice): string | null {
    const usage = this.nearbyUsage(row, near);
    if (usage !== null && usage < 0) {
      return `เลขน้อยกว่าเลขตั้งต้นของหลังนี้ (${near.previousUnit}) — มิเตอร์ไม่เดินถอยหลัง`;
    }

    // หลังบ้านคัดออกไปแล้วตั้งแต่ตอนอ่านเลข (เดินถอยหลัง หรือหน่วยพุ่งเกินเพดาน)
    if (near.meterFits === false) return 'เลขที่อ่านได้ไม่เข้ากับหลังนี้';

    return null;
  }

  /** เรียกใหม่ทั้งกอง — ใช้ตอนรายชื่อบ้านมาถึงช้า หรือเปลี่ยนหมู่บ้านที่จับคู่ */
  refreshAllNearby(): void {
    this.rows.forEach((row) => this.refreshNearby(row));
  }

  // ==========================================
  // แถวที่ไม่มีรูปแล้ว — เลขเดือนที่แล้วมาแทนสายตา
  // ==========================================

  /**
   * แถวนี้ยังมีรูปอยู่ไหม — ทั้งไฟล์ต้นฉบับ (ไว้ให้คนดู/ครอปอ่านใหม่) และรูปย่อที่จะแนบไปกับบิล
   * คิวที่กู้มาจากเครื่องไม่มีทั้งสองอย่าง (รูปก้อนใหญ่เกินโควตา localStorage จึงไม่ได้ถูกเก็บ)
   */
  hasPhoto(row: ScanRow): boolean {
    return row.file !== null || row.photoData !== null;
  }

  /**
   * โชว์เปอร์เซ็นต์ที่ AI อ่านได้หรือไม่
   *
   * ไม่มีรูปแล้ว = เปอร์เซ็นต์นั้นยืนยันอะไรไม่ได้อีก ไม่มีอะไรให้คนเอาไปเทียบสักอย่าง
   * เห็นแล้วเข้าใจผิดว่า "เลขในช่องมาจากการอ่านรูป" ทั้งที่มันคือเลขที่กรอกเอง
   */
  showConfidence(row: ScanRow): boolean {
    return row.confidence !== null && this.hasPhoto(row);
  }

  /** AI อ่านมาไม่ชัดจนต้องเตือน — เตือนอย่างเดียว ยังแก้เลขแล้วกดออกบิลเองได้ */
  lowConfidenceWarning(row: ScanRow): boolean {
    return this.showConfidence(row) && row.status !== 'saved' && (row.confidence ?? 100) < this.weakConfidence;
  }

  /**
   * แถวนี้ออกบิลไม่ได้จนกว่าจะมีรูปใหม่ — เลขไม่ได้มาจาก AI และไม่มีรูปเหลือให้ตรวจย้อนหลัง
   * ต้องคู่กับด่านเดียวกันใน blockingIssue() เสมอ ไม่งั้นปุ่มถ่ายใหม่จะไปโผล่คนละใบกับที่ติดด่าน
   */
  needsRetake(row: ScanRow): boolean {
    if (row.status === 'saved' || row.status === 'unknown') return false;

    return !this.hasPhoto(row) && this.entryMethod(row) !== 'ocr';
  }

  /**
   * เลขเดือนที่แล้วของบ้านใกล้เคียง คีย์ด้วย `บ้าน|รอบบิล` เพราะคนละรอบคือคนละเลข
   * เก็บที่ระดับหน้า ไม่ใช่ที่แถว — รูปหลายใบในกองมักเสนอบ้านหลังเดียวกัน
   */
  private previousUnitCache = new Map<string, number | null>();
  private previousUnitInFlight = new Set<string>();

  private previousUnitKey(memberId: unknown): string {
    return `${Number(memberId)}|${this.billingKey}`;
  }

  private cachedPreviousUnit(memberId: unknown): number | null {
    return this.previousUnitCache.get(this.previousUnitKey(memberId)) ?? null;
  }

  /**
   * ดึงเลขเดือนที่แล้วของทุกบ้านที่ยกมาเป็นตัวเลือกในแถวนี้ — เฉพาะแถวที่ไม่มีรูปแล้ว
   *
   * มิเตอร์ทาวน์โฮมห่างกัน 30 ซม. ปุ่มจึงบอกได้แค่ "ห่าง 0 ม." เท่ากันทุกหลัง และไม่มีรูปให้เทียบ
   * ด้วย เหลือทางเดียวที่คนตัดสินได้จริงคือเทียบเลขสะสมของแต่ละหลังกับเลขที่กรอกไว้ในช่อง
   *
   * ล้มแล้วเงียบไว้ — เป็นตัวช่วยตัดสิน ไม่ใช่ข้อมูลที่ขาดแล้วออกบิลไม่ได้
   */
  private loadNearbyPreviousUnits(row: ScanRow): void {
    if (!this.isBrowser || this.hasPhoto(row) || !row.nearby.length) return;

    const billing = this.selectedBilling;
    for (const near of row.nearby) {
      const memberId = Number(near.member?.id);
      if (!Number.isFinite(memberId)) continue;

      const key = this.previousUnitKey(memberId);
      if (this.previousUnitCache.has(key) || this.previousUnitInFlight.has(key)) continue;

      this.previousUnitInFlight.add(key);
      this.meterReadingService.getPreviousUnit(memberId, billing.month, billing.year).subscribe({
        next: (result: any) => {
          this.previousUnitInFlight.delete(key);
          const value = Number(result?.previous_unit);
          // Number(null) = 0 — บ้านที่หลังบ้านไม่มีเลขให้ ต้องเป็น null ไม่ใช่ 0
          const usable = result?.previous_unit !== null && result?.previous_unit !== undefined && Number.isFinite(value);
          this.previousUnitCache.set(key, usable ? value : null);
          this.applyCachedPreviousUnits();
          this.cdr.detectChanges();
        },
        error: (err) => {
          this.previousUnitInFlight.delete(key);
          console.error('ดึงเลขเดือนที่แล้วของบ้านใกล้เคียงไม่สำเร็จ:', err);
        }
      });
    }
  }

  /** เอาค่าที่ได้มาแล้วไปติดกับปุ่มบ้านใกล้เคียงทุกแถว (รูปหลายใบใช้บ้านหลังเดียวกันได้) */
  private applyCachedPreviousUnits(): void {
    for (const row of this.rows) {
      for (const near of row.nearby) {
        // ค่าที่มากับ candidates เป็นของรอบเดียวกันและมาพร้อมหน่วยเฉลี่ยด้วย ห้ามเอาค่าที่ยิงถาม
        // ทีหลังมาทับ — ถามไม่สำเร็จเมื่อไหร่ เลขที่คนใช้ตัดสินอยู่จะหายไปทั้งที่มีอยู่แล้ว
        if (near.meterFits === true) continue;

        near.previousUnit = this.cachedPreviousUnit(near.member?.id);
      }
    }
  }

  /** เปลี่ยนรอบบิล = เลขเดือนที่แล้วเป็นคนละตัว ต้องดึงใหม่ ไม่ใช่โชว์ของรอบเก่าค้างไว้ */
  onBillingKeyChanged(): void {
    this.applyCachedPreviousUnits();
    this.rows.forEach((row) => this.loadNearbyPreviousUnits(row));
  }

  /**
   * แนบรูปใหม่ให้แถวที่ไม่มีรูปแล้ว (คิวที่กู้มา / รูปเปิดไม่ขึ้น)
   *
   * ไม่สั่งอ่านเลขใหม่ให้เอง เพราะเลขในช่องมักถูกกรอกมือไปแล้ว การอ่านทับจะกลบของที่คนพิมพ์
   * ทิ้งโดยไม่มีใครทัน — พอมีไฟล์แล้วปุ่มครอปอ่านใหม่จะโผล่ให้กดเองอยู่แล้ว
   */
  async onRetakePicked(event: Event, row: ScanRow): Promise<void> {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0] ?? null;
    // ล้างค่าใน input ไม่งั้นเลือกไฟล์เดิมซ้ำจะไม่มี event ให้จับ
    if (input) input.value = '';
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      toast.error('ไฟล์ที่เลือกไม่ใช่ไฟล์ภาพ', { id: 'batch-retake' });
      return;
    }

    const meta = await readPhotoMetadata(file);
    const coords = toCoords(meta.latitude, meta.longitude);
    const capturedAt = parseCaptureDate(meta.captureDate);

    this.releasePreview(row);
    row.file = file;
    row.fileKey = this.keyOf(file);
    row.fileName = file.name;
    row.previewUrl = URL.createObjectURL(file);
    row.brokenImage = false;
    // รูปใหม่คือความจริงล่าสุด แต่ถ้าไฟล์ไม่มี EXIF ติดมา ของเดิมของแถวยังดีกว่าไม่มีอะไรเลย
    if (capturedAt) row.capturedAt = capturedAt;
    if (coords) {
      row.latitude = coords.lat;
      row.longitude = coords.lng;
    }
    // ข้อความเดิมพูดถึงรูปที่หายไปแล้ว ค้างไว้จะขัดกับสิ่งที่เห็นบนจอ
    row.error = null;
    row.errorCode = null;
    if (row.status === 'save_failed') row.status = 'ready';
    this.cdr.detectChanges();

    row.photoData = await this.photoDataUrl(file);
    this.matchByCoords(row);
    this.refreshAllNearby();
    this.persist();
    this.cdr.detectChanges();

    toast.success('แนบภาพใหม่ให้รายการนี้แล้ว สามารถออกบิลต่อได้', { id: 'batch-retake' });
  }

  /** มีบ้านหลังอื่นอยู่ใกล้พอ ๆ กับหลังที่เลือก — GPS ชี้ขาดไม่ได้ ต้องให้คนดู */
  hasCloseRival(row: ScanRow): boolean {
    const mine = this.distanceToSelected(row);
    if (mine === null) return false;

    return row.nearby.some(
      (near) => Number(near.member.id) !== Number(row.memberId) && near.meters - mine < this.rivalMarginMeters
    );
  }

  /**
   * ควรโชว์ปุ่มบ้านใกล้เคียงให้กดเลือกไหม — โชว์เมื่อพิกัดชี้ไม่ขาด
   * (ยังไม่รู้ว่าบ้านไหน หรือมีหลังอื่นใกล้พอ ๆ กัน) ส่วนใบที่ชัดแล้วไม่ต้องรก
   */
  showNearbyChoices(row: ScanRow): boolean {
    if (row.status === 'saved' || row.nearby.length === 0) return false;

    return !row.memberId || this.hasCloseRival(row);
  }

  /** กดเลือกบ้านจากปุ่มลัด — ถือเป็นคนเลือกเอง ผลจากหลังบ้านจะไม่มาทับทีหลัง */
  pickNearby(row: ScanRow, member: any): void {
    if (this.isBusy) return;

    // มิเตอร์ในกลุ่มที่ติดกันต้องจดไล่ตามลำดับ ห้ามข้ามไปหยิบตัวขวาก่อน
    const locked = this.clusterLockMessage(member);
    if (locked) {
      toast.error(locked, { id: 'batch-cluster-lock' });
      return;
    }

    row.memberId = member.id;
    this.onMemberChanged(row);
  }

  // ==========================================
  // กลุ่มมิเตอร์ที่ติดกันจนพิกัดแยกไม่ออก
  // ==========================================

  /**
   * ═══ ทำไมหน้านี้ต้องมีโหมดไล่ลำดับ ═══
   *
   * มิเตอร์ทาวน์โฮมเรียงติดกันบนกำแพงเดียวกัน ห่างกันราว 30 ซม. ส่วน GPS มือถือ
   * คลาดเคลื่อน 3-5 ม. ในที่โล่ง และ 10-30 ม. ใต้ชายคา — ความคลาดเคลื่อนกว้างกว่า
   * ระยะจริงเป็นสิบเท่า พิกัดจึงตอบไม่ได้เลยว่ากำลังถ่ายตัวซ้ายหรือตัวขวา
   * และคำตอบที่ได้จะ "ดูน่าเชื่อถือ" เพราะมันมาพร้อมตัวเลขเป็นเมตร
   *
   * สิ่งเดียวที่ไม่แกว่งคือ**ลำดับตำแหน่งที่จดไว้ล่วงหน้า** (sequence_index)
   * หน้านี้จึงพาไล่จดจากซ้ายไปขวาทีละหลัง แล้วล็อกหลังถัดไปไว้จนกว่าหลังก่อนหน้า
   * จะมีเลขแล้ว — คนที่ยืนอยู่หน้ากำแพงรู้เสมอว่า "ตัวถัดไปคือตัวที่อยู่ทางขวามือ"
   */
  private memberById(id: unknown): any | null {
    if (id === null || id === undefined) return null;
    return this.members.find((m) => Number(m.id) === Number(id)) ?? null;
  }

  /**
   * แถวที่กางรายการข้อสังเกตออกอยู่ (เก็บด้วย `seq` ของแถว)
   *
   * `notes()` คืนได้ทีละ 5-6 ข้อ และมักซ้ำใจความกันเอง (คำเตือน "ถ่ายรัวจุดเดิม" ขึ้นทีละคู่
   * รูปที่ 4-6, 5-6, 6-7 ทั้งที่เป็นเรื่องเดียวกัน) กองรวมกันแล้วบังหัวข้อที่ต้องลงมือทำจริง
   *
   * ⚠️ ยุบแค่ `notes()` — พวก `row-issue` ที่บอกว่าต้องทำอะไร (ยังไม่รู้ว่าบ้านไหน,
   *    ออกบิลไม่ได้) ยังโชว์เสมอ ห้ามเอาไปซ่อนตาม
   */
  private noteRows = new Set<number>();

  areNotesOpen(row: ScanRow): boolean {
    return this.noteRows.has(Number(row?.seq));
  }

  toggleNotes(row: ScanRow): void {
    const seq = Number(row?.seq);
    if (this.noteRows.has(seq)) this.noteRows.delete(seq);
    else this.noteRows.add(seq);
  }

  /** แถวที่กางกล่อง "ข้อมูลเปรียบเทียบมิเตอร์" ไว้ */
  private labRows = new Set<number>();

  isLabOpen(row: ScanRow): boolean {
    return this.labRows.has(Number(row?.seq));
  }

  toggleLab(row: ScanRow): void {
    const seq = Number(row?.seq);
    if (this.labRows.has(seq)) this.labRows.delete(seq);
    else this.labRows.add(seq);
  }

  /**
   * ข้อมูลเปรียบเทียบมิเตอร์ของรูปใบนี้ — ค่าที่ต้องเอาไปกรอก meter-pair-match-test.xlsx
   *
   * ═══ ทำไมต้องมีกล่องนี้ ═══
   *
   * ตัวเลขพวกนี้หน้าจอคิดไว้ครบแล้ว แต่กระจายอยู่คนละที่ (พิกัดอยู่ในหัวแถว ระยะอยู่บนปุ่ม
   * บ้าน ทิศอยู่อีกป้าย) คนทำการทดลองต้องไล่จดทีละจุดแล้วพิมพ์เข้า Excel เอง ซึ่งพิมพ์ผิด
   * ง่ายมากเพราะเป็นทศนิยม 6 ตำแหน่ง 200 ใบ — กล่องนี้รวบมาไว้ที่เดียว เรียงตามคอลัมน์ในไฟล์
   *
   * ⚠️ อ่านจาก `row` กับ `row.nearby` ที่คำนวณไว้แล้วล้วน ๆ **ห้ามคิดเลขใหม่ในนี้** ไม่งั้น
   *    จะมีสองความจริงในหน้าเดียว: ตัวเลขบนปุ่มบ้านกับตัวเลขในกล่องนี้ค่อย ๆ เพี้ยนจากกัน
   *    แล้วไม่มีใครรู้ว่าอันไหนคือค่าที่ระบบใช้ตัดสินจริง
   */
  labValues(row: ScanRow): {
    lat: number;
    lng: number;
    meters: { houseNo: string; distance: number; isNearest: boolean; isPicked: boolean }[];
    suggested: string | null;
    picked: string | null;
    errorMeters: number | null;
    pinGap: number | null;
    pinSide: SideLabel | null;
    pinSideCertain: boolean;
  } | null {
    const photo = toCoords(row?.latitude, row?.longitude);
    if (!photo || !row?.nearby?.length) return null;

    const nearest = row.nearby.reduce((a, b) => (b.meters < a.meters ? b : a));
    const picked = row.memberId === null ? null : row.nearby.find((n) => Number(n.member?.id) === Number(row.memberId)) ?? null;

    // ระยะระหว่างมิเตอร์สองตัวที่ใกล้ที่สุด = ตัวหารของ % ความคลาดเคลื่อนในไฟล์ Excel
    const [first, second] = [...row.nearby].sort((a, b) => a.meters - b.meters);
    const pinA = toCoords(first?.member?.latitude, first?.member?.longitude);
    const pinB = toCoords(second?.member?.latitude, second?.member?.longitude);

    return {
      lat: photo.lat,
      lng: photo.lng,
      meters: row.nearby.map((near) => ({
        houseNo: String(near.member?.house_no ?? '-'),
        distance: near.meters,
        isNearest: near === nearest,
        isPicked: picked !== null && near === picked
      })),
      suggested: String(nearest.member?.house_no ?? '-'),
      picked: picked === null ? null : String(picked.member?.house_no ?? '-'),
      errorMeters: picked === null ? null : picked.meters,
      pinGap: pinA && pinB ? distanceMeters(pinA, pinB) : null,
      pinSide: second?.sideLabel ?? null,
      pinSideCertain: second?.sideCertain === true
    };
  }

  /**
   * รูปมิเตอร์สองตัววางเรียงตามตำแหน่งจริง เพื่อให้คนเทียบกับกำแพงตรงหน้าได้ทันที
   *
   * ═══ ทำไมต้องเป็นรูป ไม่ใช่ข้อความ ═══
   *
   * ป้าย "88/2 อยู่ทางขวาของ 88/1" อ่านแล้วยังต้องแปลในหัวอีกชั้นว่าตกลงตัวที่ถืออยู่
   * คือตัวไหน คนหน้างานยืนอยู่หน้ากำแพงที่มีมิเตอร์เรียงกันจริง ๆ การเอารูปสองใบมาวาง
   * เรียงซ้าย-ขวาตามที่พิกัดบอก ทำให้เทียบกับของจริงได้ด้วยตาโดยไม่ต้องแปล
   *
   * รูปมาจากกองที่กำลังสแกนอยู่ (`rows`) ไม่ได้ไปดึงจากที่อื่น — มิเตอร์ตัวข้าง ๆ มักถูก
   * ถ่ายในรอบเดียวกันอยู่แล้ว ถ้ายังไม่มีก็บอกตรง ๆ ว่ายังไม่มี ไม่ใส่รูปมั่วมาแทน
   *
   * ⚠️ ลำดับซ้าย-ขวามาจาก `sideLabel` ซึ่งคำนวณจากหมุดที่ลงทะเบียนไว้ ต้องอ่านคู่กับ
   *    `certain` เสมอ — ที่ระยะต่ำกว่าเกณฑ์ ลำดับที่เห็นเป็นการเดา ไม่ใช่ตำแหน่งจริง
   */
  pairPhotos(row: ScanRow): {
    first: { houseNo: string; previewUrl: string | null; seq: number | null };
    second: { houseNo: string; previewUrl: string | null; seq: number | null };
    axis: 'ซ้าย-ขวา' | 'บน-ล่าง';
    sentence: string;
    certain: boolean;
  } | null {
    const [reference, other] = [...(row?.nearby ?? [])].sort((a, b) => a.meters - b.meters);
    if (!reference || !other || !other.sideLabel) return null;

    const side = other.sideLabel;
    const panelFor = (near: any) => {
      const src = this.rows.find(
        (r) => Number(r?.memberId) === Number(near.member?.id) && !!r?.previewUrl
      );
      return {
        houseNo: String(near.member?.house_no ?? '-'),
        previewUrl: src?.previewUrl ?? null,
        seq: src ? Number(src.seq) : null
      };
    };

    const refPanel = panelFor(reference);
    const otherPanel = panelFor(other);
    // 'ซ้าย' = ตัวอื่นอยู่ซ้ายของตัวอ้างอิง จึงต้องวางไว้ช่องแรก ไม่งั้นภาพกับป้ายจะค้านกัน
    const flip = side === 'ซ้าย' || side === 'บน';

    return {
      first: flip ? otherPanel : refPanel,
      second: flip ? refPanel : otherPanel,
      axis: side === 'ซ้าย' || side === 'ขวา' ? 'ซ้าย-ขวา' : 'บน-ล่าง',
      sentence: `${otherPanel.houseNo} อยู่ทาง${side}ของ ${refPanel.houseNo}`,
      certain: other.sideCertain === true
    };
  }

  /** กางตาราง "ข้อมูลรูปถ่ายทั้งชุด" ไว้ท้ายรายการรูป */
  labTablesOpen = false;

  toggleLabTables(): void {
    this.labTablesOpen = !this.labTablesOpen;
  }


  /**
   * ค่าที่ต้องเอาไปใส่ในแผ่น Photos ของไฟล์ Excel — เรียงคอลัมน์ตามไฟล์เป๊ะ
   *
   * ═══ ทำไมไม่โชว์ทุกคอลัมน์ของแผ่น Photos ═══
   *
   * แผ่นนั้นมี 18 คอลัมน์ แต่หน้าเว็บรู้จริงแค่ 6 ตัว (ชื่อไฟล์ · วันเวลา · พิกัด · เลขที่ OCR
   * อ่านได้ · confidence) ที่เหลือเป็นสิ่งที่คนต้องไปวัด/ตัดสินเอง เช่น ระยะถ่าย มุม สภาพแสง
   * เลขจริงบนหน้าปัด — เอามาโชว์เป็นช่องว่างก็ไม่ได้ช่วยอะไร มีแต่ทำให้ตารางกว้างจนหาไม่เจอ
   *
   * ⚠️ **แถวต้องตรงกับลำดับรูปบนจอเสมอ** รวมถึงรูปที่ไม่มีพิกัด ซึ่งยังต้องมีบรรทัดของตัวเอง
   *    ไม่งั้นเวลาวางลง Excel รูปที่เหลือจะเลื่อนขึ้นไปนั่งแถวของใบอื่นทั้งกองโดยไม่มีใครทัก
   */
  labPhotoRows(): {
    seq: number;
    fileName: string;
    capturedAt: string;
    lat: string;
    lng: string;
    readUnit: string;
    confidence: string;
  }[] {
    return this.rows.map((row) => {
      const c = toCoords(row?.latitude, row?.longitude);
      const unit = this.toNumberOrNull(row?.ocrUnit);
      const conf = this.toNumberOrNull(row?.ocrConfidence);

      return {
        seq: Number(row?.seq),
        fileName: String(row?.fileName ?? ''),
        capturedAt: this.excelDateTime(row?.capturedAt),
        lat: c ? c.lat.toFixed(6) : '',
        lng: c ? c.lng.toFixed(6) : '',
        readUnit: unit === null ? '' : String(unit),
        confidence: conf === null ? '' : conf.toFixed(2)
      };
    });
  }

  /**
   * คัดลอกทีละบล็อกคอลัมน์ที่ติดกันในไฟล์ ไม่รวบเป็นก้อนเดียว
   *
   * ระหว่าง G (ลองจิจูด) กับ M (read_unit) มีคอลัมน์ที่คนกรอกเองคั่นอยู่ (ระยะถ่าย มุม
   * สภาพแสง คุณภาพรูป) ถ้าคัดลอกรวบเป็นก้อนเดียวแล้ววาง ช่องว่างจะไปทับของที่คนกรอกไว้แล้ว
   * — เสียงานที่ทำมาโดยไม่มีคำเตือน จึงแยกปุ่มตามบล็อกที่หน้าเว็บเติมได้ครบจริง ๆ
   */
  copyPhotosBlock(block: 'coords' | 'read' | 'conf'): void {
    const rows = this.labPhotoRows();
    if (!rows.length) return;

    const pick = {
      coords: { cell: 'D4', label: 'ชื่อไฟล์ ถึง ลองจิจูด (D:G)',
                line: (r: any) => [r.fileName, r.capturedAt, r.lat, r.lng].join('\t') },
      read: { cell: 'M4', label: 'read_unit (M)', line: (r: any) => r.readUnit },
      conf: { cell: 'P4', label: 'confidence (P)', line: (r: any) => r.confidence }
    }[block];

    this.writeClipboard(
      rows.map(pick.line).join('\n'),
      'คัดลอก ' + pick.label + ' ของ ' + rows.length + ' ภาพแล้ว วางที่ช่อง ' + pick.cell + ' ได้ทันที'
    );
  }

  /** รูปแบบวันเวลาที่แผ่น Photos ใช้ (2026-08-21 09:15) — ว่างเมื่อรูปไม่มีวันถ่าย */
  private excelDateTime(value: unknown): string {
    const d = value instanceof Date ? value : null;
    if (!d || Number.isNaN(d.getTime())) return '';

    const pad = (n: number) => String(n).padStart(2, '0');
    return (
      d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    );
  }

  /**
   * คัดลอกพิกัดของรูปใบนี้เป็น "ละติจูด<แท็บ>ลองจิจูด" — วางลงแผ่น Photos ช่อง F ได้ตรง ๆ
   *
   * คัดลอกแค่พิกัด ไม่ใช่ทั้งแถว เพราะไฟล์ Excel คำนวณระยะ/ทิศ/% เองหมดจากพิกัดสองค่านี้
   * ส่งตัวเลขที่หน้าเว็บคิดไว้แล้วเข้าไปด้วยจะกลายเป็นค่าที่แก้มือได้ ซึ่งทำให้ตรวจสอบย้อนหลัง
   * ไม่ได้ว่าเลขในไฟล์มาจากสูตรหรือมาจากคนวาง
   */
  copyPhotoCoords(row: ScanRow): void {
    const v = this.labValues(row);
    if (!v) return;
    this.writeClipboard(this.coordLine(v.lat, v.lng), 'คัดลอกพิกัดของภาพ #' + row.seq + ' แล้ว');
  }

  /** คัดลอกพิกัดของทุกรูปในกอง เรียงตามลำดับที่เห็นบนจอ — วางทีเดียวลง Photos ได้ทั้งกอง */
  copyAllPhotoCoords(): void {
    const lines = this.rows
      .map((row) => {
        const c = toCoords(row?.latitude, row?.longitude);
        // รูปที่ไม่มีพิกัดต้องเว้นบรรทัดว่างไว้ ไม่ใช่ข้ามไป ไม่งั้นแถวที่เหลือจะเลื่อนขึ้น
        // ไปวางผิดรูปทั้งกองโดยที่หน้าตาดูปกติดี
        return c ? this.coordLine(c.lat, c.lng) : '\t';
      })
      .join('\n');

    if (!lines) return;
    this.writeClipboard(lines, 'คัดลอกพิกัด ' + this.rows.length + ' ภาพแล้ว วางลงแผ่น Photos ได้ทันที');
  }

  /** ทศนิยม 6 ตำแหน่งเท่าที่ไฟล์ Excel ใช้ — คั่นด้วยแท็บเพื่อให้ตกคนละช่องตอนวาง */
  private coordLine(lat: number, lng: number): string {
    return lat.toFixed(6) + '\t' + lng.toFixed(6);
  }

  private writeClipboard(text: string, done: string): void {
    if (!this.isBrowser || !navigator?.clipboard) {
      toast.error('เบราว์เซอร์นี้ไม่รองรับการคัดลอก', { id: 'lab-copy' });
      return;
    }

    navigator.clipboard.writeText(text).then(
      () => toast.success(done, { id: 'lab-copy' }),
      () => toast.error('คัดลอกไม่สำเร็จ', { id: 'lab-copy' })
    );
  }

  /**
   * รูปใบนี้ถ่ายจากทางไหนของหมุดบ้านหลังนั้น — บน/ล่าง/ซ้าย/ขวา
   *
   * ต่างจาก `applySides()` ที่เทียบหมุดบ้านกับหมุดบ้าน — ตัวนี้เทียบ**พิกัดในรูป**กับหมุด
   * ซึ่งเป็นคำถามที่คนโยนรูปเข้ามาถามจริง ๆ ว่า "มิเตอร์ในรูปนี้คือตัวไหน"
   *
   * คิดในหน้าเว็บเอง ไม่รอ `candidate.relative` จากหลังบ้าน — พิกัดอ่านจาก EXIF ตั้งแต่
   * ตอนเลือกไฟล์ ป้ายจึงขึ้นทันทีที่โยนรูปเข้ามา
   *
   * ⚠️ แกว่งกว่า `applySides()` เพราะพิกัดในรูปมาจากเซนเซอร์ตอนถ่าย ไม่ใช่หมุดที่จดไว้
   *    ต้องโชว์ `certain` คู่กับป้ายเสมอ
   */
  photoSide(
    row: ScanRow,
    member: any
  ): { label: SideLabel; meters: number; certain: boolean } | null {
    const photo = toCoords(row?.latitude, row?.longitude);
    const pin = toCoords(member?.latitude, member?.longitude);
    if (!photo || !pin) return null;

    // floor 0 = ตอบเสมอที่หมุดกับรูปไม่ทับกันสนิท แล้วบอกแยกว่าคำตอบนั้นยืนยันได้ไหม
    const label = sideOf(pin, photo, 0);
    if (label === null) return null;

    const meters = distanceMeters(pin, photo);
    return { label, meters, certain: meters >= SIDE_FLOOR_M };
  }

  /**
   * ละติจูด/ลองจิจูดของรูปสำหรับโชว์บนหัวแถว — null เมื่อรูปไม่มีพิกัดที่ใช้ได้
   *
   * ผ่าน toCoords() เหมือนทางอื่นทั้งหมด ค่าที่ถูกคัดทิ้ง (0,0 / ไม่ใช่ตัวเลข) จึงขึ้นเป็น
   * "ไม่มีพิกัดในรูป" ตรง ๆ ดีกว่าโชว์เลขที่ระบบเองก็ไม่ได้เอาไปจับคู่บ้าน
   * ทศนิยม 6 ตำแหน่งเท่ากับที่ copyPhotoCoords() คัดลอกออกไป จะได้เทียบกันได้ด้วยตา
   */
  photoCoordsLabel(row: ScanRow): string | null {
    const c = toCoords(row?.latitude, row?.longitude);
    return c ? c.lat.toFixed(6) + ', ' + c.lng.toFixed(6) : null;
  }

  /** ทิศของรูปเทียบกับบ้านที่เลือกไว้ในแถวนี้ — null เมื่อยังไม่ได้เลือกบ้าน */
  photoSideForRow(row: ScanRow): { label: SideLabel; meters: number; certain: boolean } | null {
    const member = this.memberById(row?.memberId);
    return member ? this.photoSide(row, member) : null;
  }

  /** บ้านทุกหลังในกลุ่มเดียวกัน เรียงตามตำแหน่งซ้าย→ขวา ([] = บ้านเดี่ยว) */
  clusterMembers(member: any): any[] {
    const cluster = member?.cluster_group_id ?? null;
    if (!cluster) return [];

    return this.members
      .filter((m) => m?.cluster_group_id === cluster)
      .sort((a, b) => Number(a.sequence_index ?? 0) - Number(b.sequence_index ?? 0));
  }

  /**
   * ป้ายบอกตำแหน่งบนกำแพง — null เมื่อบ้านหลังนี้ไม่ได้อยู่ในกลุ่ม
   *
   * ⚠️ ข้อความต้องตรงกับ BillsService.positionLabel() ของหลังบ้านคำต่อคำ
   *    ไม่งั้นข้อความที่หลังบ้านตีกลับมาจะเรียกตำแหน่งเดียวกันคนละชื่อกับที่คนเห็นบนจอ
   */
  positionLabel(member: any): string | null {
    const group = this.clusterMembers(member);
    if (!group.length) return null;

    const index = Number(member?.sequence_index ?? 0);
    if (!index) return 'ยังไม่ได้ระบุตำแหน่ง';
    if (index === 1) return 'ซ้ายสุด';
    if (index === group.length) return 'ขวาสุด';
    return group.length === 3 ? 'ตรงกลาง' : `ตัวที่ ${index} จากซ้าย`;
  }

  /** บ้านหลังนี้จดเสร็จแล้วหรือยัง — นับทั้งใบในกองนี้และบิลที่ออกไปแล้วในรอบนี้ */
  private isClusterHouseDone(membersId: unknown): boolean {
    const id = Number(membersId);

    const inBatch = this.rows.some(
      (row) => Number(row.memberId) === id && (row.status === 'saved' || row.unit !== null)
    );
    if (inBatch) return true;

    // หลังบ้านบอกมาแล้วว่าบ้านหลังนี้มีบิลของรอบนี้อยู่ — ถือว่าจดไปแล้วเหมือนกัน
    // ไม่งั้นรอบที่จดค้างไว้ครึ่งกลุ่มเมื่อวานจะกลับมาล็อกตัวที่เหลือทั้งแถบ
    return this.rows.some((row) =>
      row.candidates.some(
        (candidate) => Number(candidate.members_id) === id && candidate.already_billed
      )
    );
  }

  /** หลังก่อนหน้าในกลุ่มที่ยังไม่ได้จด — null = จดหลังนี้ได้แล้ว */
  clusterBlocker(member: any): any | null {
    const group = this.clusterMembers(member);
    if (!group.length) return null;

    const index = Number(member?.sequence_index ?? 0);
    // ยังไม่ได้กรอกลำดับให้บ้านหลังนี้ = ไม่รู้ว่ามันอยู่ตรงไหนของกำแพง
    // ปล่อยผ่านดีกว่าล็อกทั้งกลุ่มไว้เฉย ๆ (ข้อมูลที่ขาดต้องไปเติมที่หน้าทะเบียน)
    if (!index) return null;

    return (
      group.find(
        (other) =>
          Number(other.sequence_index ?? 0) > 0 &&
          Number(other.sequence_index) < index &&
          !this.isClusterHouseDone(other.id)
      ) ?? null
    );
  }

  /** ข้อความบอกว่าทำไมหลังนี้ยังกดไม่ได้ — null = กดได้ */
  clusterLockMessage(member: any): string | null {
    const blocker = this.clusterBlocker(member);
    if (!blocker) return null;

    return (
      `ต้องจดบ้าน ${blocker.house_no} (ตำแหน่ง: ${this.positionLabel(blocker)}) ให้เสร็จก่อน — ` +
      'มิเตอร์กลุ่มนี้ติดกันจนพิกัดแยกไม่ออก ต้องไล่จดจากซ้ายไปขวาทีละตัว'
    );
  }

  /** บ้านที่แถวนี้เลือกอยู่ พร้อมป้ายตำแหน่ง — ใช้โชว์บนปุ่มเลือกบ้าน */
  houseLabelWithPosition(row: ScanRow): string {
    const member = this.memberById(row.memberId);
    const label = this.memberLabel(row.memberId);
    const position = member ? this.positionLabel(member) : null;

    return position ? `${label} (ตำแหน่ง: ${position})` : label;
  }

  /** หลังถัดไปที่ต้องจดในกลุ่มของแถวนี้ — null เมื่อไม่ได้อยู่ในกลุ่ม หรือจดครบแล้ว */
  nextInCluster(row: ScanRow): any | null {
    const member = this.memberById(row.memberId);
    const group = this.clusterMembers(member);
    if (!group.length) return null;

    return group.find((other) => !this.isClusterHouseDone(other.id)) ?? null;
  }

  // ==========================================
  // เลือกบ้าน — ปุ่มเปิดรายชื่อทั้งจอ แทน dropdown
  // ==========================================

  /**
   * ทำไมไม่ใช้ <select>
   *
   * หมู่บ้านหนึ่งมีบ้านเป็นร้อยหลัง dropdown ของมือถือจึงกลายเป็นรายการยาวที่เลื่อนหาเอง
   * ทั้งที่ตอนยืนอยู่หน้าบ้าน คนรู้อยู่แล้วว่าจะเลือกหลังไหน — และที่แย่กว่านั้นคือ
   * dropdown ไม่มีที่ให้แสดง "ห่างกี่เมตร / รอบก่อนใช้กี่หน่วย / รูปใบอื่นจองไปแล้ว"
   * ซึ่งเป็นข้อมูลทั้งหมดที่ใช้ตัดสินว่าหลังไหนถูก แถวที่ GPS แยกไม่ออกจึงเดาไม่ได้เลย
   */
  housePickerRow: ScanRow | null = null;
  houseSearch = '';

  openHousePicker(row: ScanRow): void {
    if (this.isBusy || row.status === 'saved') return;

    this.housePickerRow = row;
    this.houseSearch = '';
  }

  closeHousePicker(): void {
    this.housePickerRow = null;
  }

  /**
   * รายชื่อบ้านของกล่องเลือก เรียงตาม "ใกล้จุดถ่ายรูปก่อน"
   *
   * บ้านที่รูปใบอื่นในกองจองไปแล้วยังอยู่ในรายการแต่กดไม่ได้ (เหตุผลเดียวกับปุ่มบ้านใกล้เคียง
   * — กดไปก็ติดด่าน "ซ้ำในกอง" อยู่ดี แต่ต้องเห็นว่ามันมีอยู่ ไม่ใช่หายไปเฉย ๆ)
   */
  housePickerOptions(): {
    member: any;
    meters: number | null;
    usage: number | null;
    takenBySeq: number | null;
    position: string | null;
    locked: string | null;
  }[] {
    const row = this.housePickerRow;
    if (!row) return [];

    const photo = row.latitude !== null && row.longitude !== null
      ? { lat: row.latitude, lng: row.longitude }
      : null;

    const term = this.houseSearch.trim().toLowerCase();

    return this.matchableMembers
      .filter((member) => {
        if (!term) return true;
        const name = `${member.house_no ?? ''} ${member.fname ?? ''} ${member.lname ?? ''}`.toLowerCase();
        return name.includes(term);
      })
      .map((member) => {
        const coords = toCoords(member?.latitude, member?.longitude);
        const candidate = row.candidates.find((c) => Number(c.members_id) === Number(member.id));

        return {
          member,
          meters: photo && coords ? distanceMeters(photo, coords) : null,
          usage: candidate ? Number(candidate.usage_unit) : null,
          takenBySeq: this.takenBySeq(row, member.id),
          position: this.positionLabel(member),
          // ล็อกไว้เพราะยังไม่ได้จดตัวที่อยู่ทางซ้ายของมัน (ไม่ใช่เพราะบ้านนี้ผิดอะไร)
          locked: this.clusterLockMessage(member)
        };
      })
      .sort((a, b) => {
        // บ้านที่ไม่มีพิกัดไม่ได้แปลว่าอยู่ไกล แค่เทียบไม่ได้ — ต่อท้ายไว้ ไม่ใช่ตัดทิ้ง
        if (a.meters === null && b.meters === null) {
          return String(a.member.house_no).localeCompare(String(b.member.house_no), 'th');
        }
        if (a.meters === null) return 1;
        if (b.meters === null) return -1;
        return a.meters - b.meters;
      });
  }

  /** เลือกบ้านจากกล่อง — เดินทางเดียวกับปุ่มบ้านใกล้เคียง แล้วปิดกล่องให้เลย */
  pickHouse(member: any): void {
    const row = this.housePickerRow;
    if (!row) return;

    this.pickNearby(row, member);
    this.closeHousePicker();
  }

  /** ปล่อยบ้านที่เลือกไว้ — ใช้ตอนกดผิดหลัง ต้องมีทางถอยที่ไม่ต้องรีเฟรชหน้า */
  clearHouse(): void {
    const row = this.housePickerRow;
    if (!row || this.isBusy) return;

    row.memberId = null;
    this.onMemberChanged(row);
    this.closeHousePicker();
  }

  /**
   * พิกัดในรูป "ค้าน" บ้านที่เลือกอยู่ — เทียบได้แล้วห่างเกินที่ GPS เพี้ยนได้
   * ไม่มีพิกัดฝั่งใดฝั่งหนึ่งไม่นับว่าค้าน (เทียบไม่ได้ ≠ ขัดแย้ง)
   */
  private coordsDisagree(row: ScanRow): boolean {
    const meters = this.distanceToSelected(row);
    return meters !== null && meters > this.conflictMeters;
  }

  /**
   * ระยะที่ถือว่า "ยืนใกล้อีกหลังมากกว่าจนความคลาดเคลื่อนอธิบายไม่ได้" (เมตร)
   *
   * ตรงกับ ScanBatchService.GPS_COMBINED_ERROR_M ของหลังบ้าน: หมุดที่จดไว้คลาดได้ 20 ม.
   * จุดที่ถ่ายจริงคลาดได้อีก ~30 ม. ความคลาดเคลื่อนอิสระบวกกันแบบ RSS ได้ √(20²+30²) ≈ 36
   * ผลต่างระยะที่น้อยกว่านี้อธิบายด้วยความเพี้ยนของการวัดได้หมด จึงไม่ใช่ข้อขัดแย้ง
   */
  private readonly contradictMarginMeters = 36;

  /**
   * พิกัด **ค้าน** บ้านที่เลขมิเตอร์ชี้มา — null = ไม่ค้าน (หรือเทียบไม่ได้)
   *
   * ═══ ด่านนี้ตอบคำถามที่ coordsDisagree() ตอบไม่ได้ ═══
   *
   * coordsDisagree() ดูระยะ**สัมบูรณ์** (เกิน 50 ม. = คนละบ้าน) ซึ่งปล่อยเคสนี้ผ่าน:
   * บ้านที่เลขชี้มาอยู่ห่าง 40 ม. (ผ่าน) แต่มีอีกหลังห่างแค่ 2 ม. — ยืนอยู่ที่มิเตอร์ของ
   * อีกหลังชัด ๆ ทั้งที่เลขบังเอิญเข้ากับหลังที่อยู่ไกล ซึ่งเกิดได้จริงเมื่อสองหลังมีเลข
   * สะสมใกล้กันและหน่วยที่ใช้พอ ๆ กัน ใบแบบนี้เคยไหลออกไปเป็นบิลเองผ่าน isConfirmedByMeterUnit()
   *
   * ═══ ทำไมเป็นแค่ "ด่านค้าน" ไม่ใช่ "ตัวตัดสิน" ═══
   *
   * ค้านแล้วหยุดไม่ให้ระบบออกบิลเอง **แต่ไม่เปลี่ยนบ้านให้** — พิกัดยังเป็นข้อมูลที่แยก
   * บ้านห่างกัน 4–20 ม. ไม่ออกอยู่ดี การให้มันไปทับบ้านที่เลขมิเตอร์ชี้มาคือเอาสัญญาณ
   * ที่แย่กว่าไปทับสัญญาณที่ดีกว่า ตรงนี้จึงบอกแค่ว่า "สองทางตอบไม่ตรงกัน คนช่วยดูที"
   *
   * ⚠️ ไม่แตะกลุ่มมิเตอร์ที่ติดกัน — ในกลุ่มนั้นระยะทางเป็นเสียงรบกวนล้วน ๆ ด่านที่สร้าง
   *    จากระยะทางจะฟ้องมั่วทุกใบจนคนเลิกอ่าน (เหตุผลเต็มที่ matchByCoords)
   */
  coordsContradictMeter(row: ScanRow): string | null {
    if (row.status === 'saved') return null;
    // ตรวจเฉพาะบ้านที่ "เลขมิเตอร์ชี้มา" — บ้านที่คนเลือกเองหรือที่พิกัดเป็นคนชี้ ไม่มีสองทางให้ค้านกัน
    if (row.matchedBy !== 'system' || row.matchedByCoords) return null;

    const mine = this.distanceToSelected(row);
    if (mine === null) return null;

    const selected = this.memberById(row.memberId);
    if (this.clusterMembers(selected).length) return null;

    const rival = row.nearby.reduce<NearbyChoice | null>((closest, near) => {
      if (Number(near.member?.id) === Number(row.memberId)) return closest;
      if (this.clusterMembers(near.member).length) return closest;
      return closest === null || near.meters < closest.meters ? near : closest;
    }, null);

    if (!rival || mine - rival.meters <= this.contradictMarginMeters) return null;

    const side = toCoords(selected?.latitude, selected?.longitude);
    const rivalCoords = toCoords(rival.member?.latitude, rival.member?.longitude);
    const where = side && rivalCoords ? sideOf(side, rivalCoords) : null;

    return (
      `เลขมิเตอร์ชี้บ้าน ${selected?.house_no} (ห่าง ${Math.round(mine)} ม.) ` +
      `แต่จุดถ่ายภาพอยู่ที่บ้าน ${rival.member?.house_no} (ห่าง ${Math.round(rival.meters)} ม.)` +
      (where ? ` ซึ่งอยู่ทาง${where}ของบ้าน ${selected?.house_no}` : '') +
      ' — สองทางตอบไม่ตรงกัน กรุณาตรวจก่อนออกบิล'
    );
  }

  /**
   * หลังบ้านชี้บ้านหลังนี้จาก **เลขมิเตอร์** แบบมั่นใจสูง
   *
   * เลขมิเตอร์เป็นยอดสะสมที่แต่ละบ้านห่างกันมาก จึงแม่นกว่า GPS ที่แยกบ้านห่างกัน
   * 8–20 ม. ไม่ออก — ทางนี้จึงเชื่อได้พอ ๆ กับพิกัด และเป็นทางเดียวที่เหลือสำหรับ
   * รูปจากมือถือที่ปิด GPS หรือบ้านที่ยังไม่เคยเก็บพิกัดไว้ (ก่อนหน้านี้ตกไปทั้งกอง)
   *
   * ต้องเป็นข้อเสนอจากหลังบ้านเท่านั้น (matchedByCoords = จับคู่จากพิกัด ซึ่งตั้งเป็น
   * "ควรตรวจก่อน" อยู่แล้ว) และถ้ามีพิกัดครบทั้งสองฝั่งก็ต้องไม่ค้างกันด้วย
   */
  private isConfirmedByMeterUnit(row: ScanRow): boolean {
    if (row.matchedBy !== 'system' || row.matchedByCoords) return false;
    if (row.matchConfidence !== 'high') return false;

    return !this.coordsDisagree(row);
  }

  /**
   * แถวที่ระบบออกบิลให้เองทันทีหลังอ่านเลขเสร็จ
   *
   * ต้อง "ยืนยันบ้านได้" ด้วยทางใดทางหนึ่ง:
   *   ก. พิกัดในรูปห่างจากมิเตอร์ของบ้านไม่เกิน 25 ม. — สั้นกว่าระยะที่ใช้เดาบ้าน (50 ม.)
   *      ครึ่งหนึ่ง เพราะตรงนี้ไม่มีคนมาตรวจซ้ำแล้ว บ้านที่พิกัดในทะเบียนเพี้ยนตกด่านนี้เอง
   *   ข. หลังบ้านจับคู่จากเลขมิเตอร์แบบมั่นใจสูง และพิกัด (ถ้ามี) ไม่ค้าน
   *
   * แล้วต้องไม่มีอะไรน่าสงสัยเลยสักอย่าง:
   *   1. ไม่ติดด่านปกติ (มีเลขมิเตอร์ · ไม่ติดลบ · ไม่ซ้ำในกอง · ไม่มีบิลของรอบนี้อยู่แล้ว)
   *   2. AI อ่านเลขชัด ≥ 85% — อ่านมั่ว ๆ แล้วบ้านถูกก็ยังเป็นบิลผิดยอด และเลขที่เพี้ยน
   *      ไม่กี่หน่วยลอดด่านหน่วยน้ำ/จำนวนหลักของหลังบ้านไปได้สบาย
   *   3. รูปมีวันถ่าย และวันถ่ายอยู่ในรอบเดือนที่กำลังออก — ไม่มีวันถ่ายแปลว่าบิลจะไปลง
   *      วันที่กดอัปโหลด ซึ่งเพี้ยนตั้งแต่วันจดไปจนถึงจำนวนวันของรอบถัดไป
   *   4. หลังบ้านไม่ได้แนบคำเตือนมา และหน่วยน้ำไม่พุ่งผิดปกติ
   *   5. เลขมิเตอร์กับพิกัดไม่ได้ตอบคนละหลัง (ดู coordsContradictMeter)
   *
   * ⚠️ ด่านของหลังบ้านยังทำงานเต็มที่ทุกใบและไม่เคยถูกข้ามให้: เลขน้อยกว่าเลขตั้งต้น
   *    (เช็คก่อนยิง) · หน่วยน้ำสูงผิดปกติ · จำนวนหลักบนหน้าปัดเปลี่ยน — ธง confirm_*
   *    ไม่เคยถูกส่งเป็น true เอง ใบที่ติดด่านตกมาให้คนกดยืนยันเสมอ
   */
  autoSavable(row: ScanRow): boolean {
    if (row.status === 'saved') return false;
    if (this.blockingIssue(row) !== null) return false;

    if (row.confidence === null || row.confidence < this.trustedConfidence) return false;
    if (row.capturedAt === null || this.isOutsideBillingMonth(row)) return false;
    if (row.warnings.length > 0) return false;
    if (this.abnormalUsage(row)) return false;
    // เปลี่ยนมิเตอร์คือรอบที่ยอดคิดจากเลขสองตัวคนละก้อน ผิดแล้วมองไม่ออกจากยอดบนบิล
    // ใบแบบนี้ต้องผ่านตาคนตอนกดออกบิลเสมอ ไม่ใช่ไหลออกไปเองพร้อมกองที่พิกัดตรงแปะ
    if (row.confirmMeterReset) return false;
    // เลขมิเตอร์กับพิกัดตอบคนละหลัง — ทางใดทางหนึ่งผิดแน่ ๆ ต้องมีคนดูก่อนเสมอ
    if (this.coordsContradictMeter(row) !== null) return false;

    return this.isConfirmedByCoords(row) || this.isConfirmedByMeterUnit(row);
  }

  /**
   * ใบที่ยังไม่เสร็จลอยขึ้นบนสุด ใบที่ออกบิลแล้วจมลงล่าง
   *
   * กองหนึ่งมีได้ถึง 200 ใบ ถ้าเรียงตามลำดับรูปเฉย ๆ ใบที่ติดด่านจะกระจายแทรกอยู่กลาง
   * กองใบที่เขียวหมดแล้ว คนต้องเลื่อนไล่ดูทีละใบว่าเหลืออะไรต้องแก้ — ซึ่งจุดนี้แหละที่คนเลิกไล่
   * แล้วปิดหน้าไปทั้งที่ยังมีใบค้าง
   *
   * เลข #seq ยังเป็นลำดับรูปเดิมเสมอ ย้อนกลับไปหาว่ารูปไหนอยู่ตรงไหนในกองได้
   * และ sort ของ JS เสถียรตามสเปก ใบในกลุ่มเดียวกันจึงไม่สลับที่กันเอง
   */
  private floatUnfinished(): void {
    this.rows.sort((a, b) => Number(a.status === 'saved') - Number(b.status === 'saved'));
  }

  get savableRows(): ScanRow[] {
    return this.rows.filter((row) => row.status !== 'saved' && this.blockingIssue(row) === null);
  }

  get autoSavableRows(): ScanRow[] {
    return this.rows.filter((row) => this.autoSavable(row));
  }

  get savedCount(): number {
    return this.rows.filter((row) => row.status === 'saved').length;
  }

  get needsAttention(): number {
    return this.rows.filter((row) => row.status !== 'saved' && this.blockingIssue(row) !== null).length;
  }

  get isBusy(): boolean {
    return this.isAnalyzing || this.isSaving || this.isRereading;
  }

  get progressPercent(): number {
    if (!this.progress.total) return 0;
    return Math.min(100, (this.progress.done / this.progress.total) * 100);
  }

  /**
   * ด่านที่แถวนี้ติดอยู่และคนกดยืนยันเองได้ — null เมื่อไม่มีปุ่มให้กด
   *
   * ตัดสินจากรหัสที่หลังบ้านแนบมาเป็นหลัก ใบที่มีรหัสแล้วแต่ไม่อยู่ในตาราง (รูปถูกใช้ไปแล้ว ·
   * บิลจ่ายเงินแล้ว) ต้องไม่มีปุ่มโผล่มาเลย จึงไม่ถอยไปเดาจากข้อความต่อ
   */
  pendingConfirm(row: ScanRow): ConfirmStep | null {
    if (row.status !== 'save_failed') return null;

    const step = row.errorCode
      ? CONFIRM_STEPS.find((s) => s.code === row.errorCode)
      : CONFIRM_STEPS.find((s) => s.legacy !== null && s.legacy.test(row.error ?? ''));

    // กดยืนยันไปแล้วแต่ยังไม่ผ่าน = ติดด่านอื่นซ้อนอยู่ ปุ่มเดิมจึงต้องไม่ค้างให้กดวนอีก
    return step && !row[step.flag] ? step : null;
  }

  /** กดยืนยันแล้วเข้าคิวใหม่ — ธงจะถูกส่งไปกับใบนี้ตอนกดออกบิลรอบหน้า */
  confirmStep(row: ScanRow, step: ConfirmStep): void {
    if (this.isBusy) return;

    row[step.flag] = true;
    row.error = null;
    row.errorCode = null;
    row.status = 'ready';
    this.persist();
  }

  /** ล้างคำยืนยันทั้งหมดของแถว — ใช้ตอนเลขเปลี่ยน คำยืนยันของเลขตัวเก่าใช้ต่อไม่ได้ */
  private clearConfirms(row: ScanRow): void {
    row.confirmHighUsage = false;
    row.confirmDigitChange = false;
    row.confirmLowConfidence = false;
    row.confirmDuplicateLocation = false;
    row.confirmStalePhoto = false;
    row.confirmMeterReset = false;
    row.oldMeterFinalUnit = null;
  }

  /**
   * จำนวนหลักที่ส่งไปให้ด่านตรวจ — undefined เมื่อคนแก้เลขเอง
   * เลขที่ผ่านตาคนมาแล้วเชื่อถือได้กว่าที่ AI นับไว้ และหลังบ้านจะข้ามด่านนี้ให้เอง
   */
  private digitsToSend(row: ScanRow): number | undefined {
    if (row.meterDigits === null || row.ocrUnit === null) return undefined;
    return row.unit === row.ocrUnit ? row.meterDigits : undefined;
  }

  /**
   * เลขของแถวนี้มาจากไหน — หลังบ้านใช้ตัดสินว่าจะบังคับให้มีรูปไหม
   *
   *   'ocr'                   เลขยังเป็นค่าที่ AI อ่านมาเป๊ะ ๆ
   *   'manual_after_ocr_fail' AI อ่านไม่ออกเลย (ocrUnit ว่าง) คนพิมพ์แทน
   *   'manual'                AI อ่านได้ แต่คนแก้ทับ
   *
   * แยกสองแบบหลังออกจากกันเพราะความหมายต่างกันเวลาไล่ตรวจย้อนหลัง: แบบแรกคือรูป
   * ที่โมเดลอ่านไม่ได้ (หน้าปัดฝ้า/โคลนบัง) แบบหลังคือคนเห็นว่าโมเดลอ่านผิดแล้วแก้
   */
  private entryMethod(row: ScanRow): 'ocr' | 'manual' | 'manual_after_ocr_fail' {
    if (row.ocrUnit !== null && row.unit === row.ocrUnit) return 'ocr';
    return row.ocrUnit === null ? 'manual_after_ocr_fail' : 'manual';
  }

  /**
   * ความมั่นใจที่ส่งไปให้ด่านตรวจ — เงื่อนไขเดียวกับ digitsToSend
   * คนแก้เลขเองแล้วยังส่งไป จะกลายเป็นบล็อกเลขที่เทียบกับหน้าปัดมาแล้วด้วยคะแนนของเลขตัวเก่า
   */
  private confidenceToSend(row: ScanRow): number | undefined {
    if (row.ocrConfidence === null || row.ocrUnit === null) return undefined;
    return row.unit === row.ocrUnit ? row.ocrConfidence : undefined;
  }

  // ==========================================
  // ออกบิลทีละใบ
  // ==========================================

  saveAll(): void {
    if (this.isBusy) return;

    const queue = this.savableRows;
    if (!queue.length) {
      toast.error('ยังไม่มีรายการที่พร้อมออกบิล', { id: 'batch-save-none' });
      return;
    }

    this.runQueue(queue);
  }

  /**
   * ใบที่จะถูกยิงทั้งที่ยังไม่ผ่านด่านฝั่งหน้าเว็บ — ไว้บอกจำนวนในกล่องถามยืนยัน
   * คนต้องเห็นตัวเลขนี้ก่อนกด ไม่งั้น "ยืนยัน" กลายเป็นการกดผ่านของที่ไม่รู้ว่ามีอยู่
   */
  get forcedRows(): ScanRow[] {
    return this.savableRows.filter((row) => !this.autoSavable(row));
  }

  /**
   * ใบที่พิกัดในรูปชี้บ้านได้แบบไม่ต้องถาม — ยิงเองทันทีตั้งแต่อ่านเลขเสร็จ
   *
   * "ตรงแปะ" = จุดถ่ายรูปห่างมิเตอร์ของบ้านนั้นไม่เกิน 25 ม. และไม่มีบ้านหลังอื่นใกล้พอ ๆ กัน
   * (isConfirmedByCoords) บวกกับด่านที่เหลือของ autoSavable ครบทุกข้อ — ชุดนี้คือของเดิม
   * ที่เคยยิงเองอยู่แล้ว จึงไม่ต้องเสียเวลาให้คนกดซ้ำ
   *
   * ใบที่หลังบ้านชี้จากเลขมิเตอร์ (ไม่มีพิกัดมายืนยัน) ตกไปอยู่ในกล่องถาม — ไม่ใช่ "พิกัดตรงแปะ"
   */
  get instantRows(): ScanRow[] {
    return this.rows.filter((row) => this.autoSavable(row) && this.isConfirmedByCoords(row));
  }

  /**
   * อ่านเลขเสร็จแล้วเดินต่อเอง: ยิงใบที่พิกัดตรงแปะก่อน จบคิวแล้วค่อยถามเรื่องที่เหลือ
   *
   * แยกสองจังหวะเพราะคิวเดินทีละใบ ถ้าขึ้นกล่องถามคาไว้ระหว่างที่บิลกำลังทยอยออก
   * ตัวเลขในกล่องจะเป็นของก่อนคิวเดิน แล้วคนจะกดยืนยันชุดที่ไม่ตรงกับที่เห็น
   */
  private runAfterAnalyze(): void {
    if (this.isBusy) return;

    const instant = this.instantRows;
    if (!instant.length) {
      this.askForceSave();
      return;
    }

    this.askAfterQueue = true;
    toast.success(`พิกัดตรงกัน ระบบออกบิลให้แล้ว ${instant.length} ใบ`, { id: 'batch-auto-save' });
    this.runQueue(instant);
  }

  /**
   * ขอออกบิลใบที่เหลือทั้งกอง
   *
   * ไม่ยิงเองเงียบ ๆ เพราะชุดนี้รวมใบที่ยังไม่ยืนยันบ้าน/AI อ่านไม่ชัด/หน่วยพุ่งไว้ด้วย
   * กล่องถามคือด่านสุดท้ายที่เหลือของฝั่งหน้าเว็บ
   */
  private askForceSave(): void {
    if (this.isBusy) return;

    const queue = this.savableRows;
    if (!queue.length) return;

    this.forceConfirm = { total: queue.length, skipped: this.forcedRows.length };
    this.cdr.detectChanges();
  }

  /** กดยืนยันในกล่อง — คิวคิดใหม่ ณ ตอนกด ไม่ใช้ชุดที่จำไว้ตอนอ่านเลขเสร็จ */
  confirmForceSave(): void {
    if (this.isBusy) return;

    this.forceConfirm = null;
    const queue = this.savableRows;
    if (!queue.length) {
      toast.error('ยังไม่มีรายการที่พร้อมออกบิล', { id: 'batch-save-none' });
      return;
    }

    toast.success(`กำลังออกบิล ${queue.length} ใบ`, { id: 'batch-auto-save' });
    this.runQueue(queue);
  }

  /** ไม่ยืนยัน = ไม่ยิงสักใบ ปล่อยให้คนไล่ตรวจแล้วกดปุ่มออกบิลเองตามเดิม */
  cancelForceSave(): void {
    this.forceConfirm = null;
  }

  private runQueue(queue: ScanRow[]): void {
    this.isSaving = true;
    this.stopRequested = false;
    this.progress = { done: 0, total: queue.length };

    // ดึงเรทค่าน้ำครั้งเดียวใช้ทั้งกอง ไม่ต้องถามซ้ำทุกใบ
    this.meterReadingService.getActiveWaterRate().subscribe({
      next: (rate) => {
        if (!rate?.id) {
          this.isSaving = false;
          this.cdr.detectChanges();
          toast.error('ยังไม่มีอัตราค่าน้ำที่เปิดใช้งาน กรุณาตั้งอัตราค่าน้ำก่อน', { id: 'batch-no-rate' });
          return;
        }
        this.saveNext(queue, 0, rate.id);
      },
      error: (err) => {
        this.isSaving = false;
        this.cdr.detectChanges();
        toast.error(extractErrorMessage(err, 'ดึงอัตราค่าน้ำไม่สำเร็จ กรุณาลองใหม่อีกครั้ง'), { id: 'batch-no-rate' });
      }
    });
  }

  private saveNext(queue: ScanRow[], index: number, rateId: number): void {
    if (index >= queue.length || this.stopRequested) {
      this.isSaving = false;
      this.cdr.detectChanges();

      const done = queue.slice(0, index);
      const failed = done.filter((row) => row.status === 'save_failed').length;
      // สั่งหยุดกลางคิว = ไม่ใช่จังหวะที่จะเสนอออกบิลชุดต่อไปให้
      const askNext = this.askAfterQueue && !this.stopRequested;
      this.askAfterQueue = false;

      if (this.stopRequested) {
        this.stopRequested = false;
        toast.success(`หยุดแล้ว ออกบิลทั้งหมด ${done.length - failed} ใบ`, { id: 'batch-save-done' });
        return;
      }

      toast.success(
        failed ? `ออกบิลสำเร็จ ${done.length - failed} ใบ ไม่สำเร็จ ${failed} ใบ` : `ออกบิลครบ ${queue.length} ใบแล้ว`,
        { id: 'batch-save-done' }
      );

      // ใบที่พิกัดตรงแปะออกไปแล้ว ที่เหลือ (ถ้ายังมี) ต้องผ่านการกดยืนยันของคน
      if (askNext) this.askForceSave();
      return;
    }

    const row = queue[index];
    // ปัดเศษด้วย เพราะเลขที่คนพิมพ์เองไม่ได้ผ่าน toUnit() มาเหมือนเลขที่ AI อ่าน
    const currentUnit = Math.round(Number(row.unit));

    row.status = 'saving';
    row.error = null;
    // รหัสด่านของรอบก่อนต้องไม่ค้างมาถึงรอบนี้ ไม่งั้นปุ่มยืนยันของด่านเก่าจะโผล่คู่กับ
    // ข้อความของด่านใหม่ที่ยังไม่มีรหัส
    row.errorCode = null;
    this.cdr.detectChanges();

    const billing = this.selectedBilling;

    /**
     * ถามเลขตั้งต้นก่อนเขียนจริง — ในโหมดกองไม่มีใครนั่งดูทีละใบ
     * ถ้าเลือกบ้านผิดแล้วเลขบังเอิญผ่านด่าน จะได้บิลผิดบ้านโดยไม่มีใครทัน
     */
    this.meterReadingService.getPreviousUnit(Number(row.memberId), billing.month, billing.year).subscribe({
      next: (res: any) => {
        const previous = Number(res?.previous_unit);
        // ยืนยันว่าเปลี่ยนมิเตอร์แล้วก็ต้องผ่านด่านนี้ไปได้ ไม่งั้นกดยืนยันไปก็ตกที่เดิมทุกรอบ
        // (หลังบ้านยังตรวจซ้ำเองอยู่ ธงที่ส่งไปเป็นแค่คำอนุญาต ไม่ใช่การข้ามด่าน)
        if (!row.confirmMeterReset && Number.isFinite(previous) && currentUnit < previous) {
          row.status = 'save_failed';
          row.error = `เลข ${currentUnit} น้อยกว่าเลขตั้งต้นของบ้านนี้ (${previous}) มิเตอร์ไม่เดินถอยหลัง — ตรวจว่าเลือกบ้านถูกไหม`;
          this.progress.done = index + 1;
          this.persist();
          this.saveNext(queue, index + 1, rateId);
          return;
        }
        this.postBill(queue, index, rateId, currentUnit, billing);
      },
      // ถามไม่ได้ก็ไม่ควรบล็อกทั้งกอง หลังบ้านตรวจซ้ำอยู่แล้วตอนออกบิล
      error: () => this.postBill(queue, index, rateId, currentUnit, billing)
    });
  }

  /**
   * ใบเดิมของรอบนี้มี id อะไร — ต้องรู้ "ก่อน" ยิงออกบิล เพราะหลังยิงแล้วบ้านหลังนั้นจะมี
   * บิลของเดือนเดียวกันสองใบ แล้วแยกไม่ออกว่าใบไหนคือใบเก่าที่ต้องเก็บกวาด (ดู dropReplacedBill)
   */
  private postBill(
    queue: ScanRow[],
    index: number,
    rateId: number,
    currentUnit: number,
    billing: { month: string; year: string }
  ): void {
    const row = queue[index];

    if (!this.replaceExisting || !this.alreadyBilled(row)) {
      this.sendBill(queue, index, rateId, currentUnit, billing, null);
      return;
    }

    this.meterReadingService.getBillForMonth(Number(row.memberId), billing.month, billing.year).subscribe({
      next: (bill: any) => this.sendBill(queue, index, rateId, currentUnit, billing, bill?.id ?? null),
      // ถามไม่ได้ก็ออกบิลต่อ แค่เก็บกวาดใบเก่าให้ไม่ได้เท่านั้น
      error: () => this.sendBill(queue, index, rateId, currentUnit, billing, null)
    });
  }

  private sendBill(
    queue: ScanRow[],
    index: number,
    rateId: number,
    currentUnit: number,
    billing: { month: string; year: string },
    oldBillId: number | null
  ): void {
    const row = queue[index];
    // Persist before HTTP starts so a closed tab recovers an uncertain request
    // with the same identity, instead of treating it as an unsent reading.
    this.persist();

    this.meterReadingService
      .saveBillFromScan({
        members_id: Number(row.memberId),
        water_rates_id: rateId,
        current_unit: currentUnit,
        reading_date: this.print.isoDate(row.capturedAt ?? new Date()),
        create_by: this.auth.admin()?.id,
        replace: this.replaceExisting,
        // ข้ามด่านหน่วยผิดปกติได้เฉพาะแถวที่คนกดยืนยันเองแล้ว
        confirm_high_usage: row.confirmHighUsage,
        // ด่านกันอ่านหลักหาย/หลักเกิน — ส่งเฉพาะแถวที่เลขยังเป็นค่าที่ AI อ่านมา
        meter_digits: this.digitsToSend(row),
        confirm_digit_change: row.confirmDigitChange,
        // ด่านกันเลขที่ AI อ่านมาไม่ชัด (เช่น 1250 → 1258 ที่ลอดด่านอื่นไปได้หมด)
        read_confidence: this.confidenceToSend(row),
        confirm_low_confidence: row.confirmLowConfidence,
        // ด่านกันรูปเดิมถูกส่งซ้ำ / รูปที่ถ่ายไว้ก่อนรอบนี้
        confirm_duplicate_location: row.confirmDuplicateLocation,
        confirm_stale_photo: row.confirmStalePhoto,
        // เปลี่ยนมิเตอร์ใหม่ — ธงกับเลขปิดของตัวเก่าต้องไปด้วยกันเสมอ ส่งธงเปล่า ๆ ไป
        // หลังบ้านจะคิดหน่วยจากเลขใหม่ − เลขตั้งต้น ซึ่งติดลบ = ค่าน้ำรอบนั้นหายทั้งก้อน
        confirm_meter_reset: row.confirmMeterReset,
        old_meter_final_unit: row.confirmMeterReset ? Number(row.oldMeterFinalUnit) : undefined,
        billing_month: billing.month,
        billing_year: billing.year,
        // ที่มาของบ้านในใบนี้ — หลักฐานย้อนหลัง ไม่ใช่ด่าน (ไม่มีอะไรฝั่งหลังบ้านอ่านค่านี้)
        // ส่งค่า ณ ตอนกดออกบิลจริง ไม่ใช่ตอนจับคู่ครั้งแรก เพราะคนแก้บ้านทีหลังได้
        // และค่าที่ต้องเก็บคือ "ตอนบิลออก ใครเป็นคนเลือกบ้านหลังนี้"
        matched_by: row.matchedBy,
        match_confidence: row.matchConfidence ?? undefined,
        // ส่งพิกัด/เวลาที่ถ่ายไปเก็บด้วย หลังบ้านเอาไปเรียนรู้ตำแหน่งมิเตอร์ของบ้านหลังนี้
        latitude: row.latitude ?? undefined,
        longitude: row.longitude ?? undefined,
        captured_at: row.capturedAt ? row.capturedAt.toISOString() : undefined,
        // รูปหน้าปัดติดไปกับบิลด้วย ไม่งั้นบิลจากโหมดกองจะไม่มีหลักฐานให้เปิดดูย้อนหลังเลย
        // (ใบที่เลขมาจาก AI ล้วน ๆ และย่อรูปไม่ทัน ยังออกบิลได้ — แต่ใบที่กรอกเองไม่ได้
        //  ดู blockingIssue ซึ่งกันไว้ตั้งแต่ก่อนเข้าคิวแล้ว)
        meter_photo: row.photoData ?? undefined,
        // เลขมาจาก AI หรือคนพิมพ์ — หลังบ้านบังคับให้ใบที่กรอกเองต้องมีรูปเสมอ
        entry_method: this.entryMethod(row),
        // กันบิลซ้ำตอนยิงซ้ำ: ยิงด้วยรหัสเดิมได้บิลใบเดิมกลับมา ไม่ใช่ใบที่สอง
        // สำคัญกับแถวสถานะ 'unknown' (ค้างตอนกำลังยิง) ที่คนจะกดออกบิลซ้ำเสมอ
        client_uuid: row.clientUuid
      })
      .subscribe({
        next: (bill: any) => {
          row.status = 'saved';
          row.errorCode = null;
          row.billId = bill?.id ?? null;
          this.dropReplacedBill(oldBillId, row.billId);
          // บิลออกแล้ว = ยืนยันแล้วว่ารูปใบนี้เป็นของบ้านหลังนี้จริง
          // ถ้าพิกัดที่บ้านเก็บไว้เสีย นี่คือจังหวะที่รู้ได้ชัดที่สุดว่าต้องตามไปแก้หลังไหน
          this.reportCoordsMismatch(row);
          // ใบนี้เสร็จแล้ว ดันลงล่างทันทีให้ใบที่ยังค้างเลื่อนขึ้นมาอยู่ในสายตา
          // (คิวที่กำลังยิงเป็นสำเนาคนละก้อนกับ this.rows การสลับที่ตรงนี้ไม่กระทบลำดับยิง)
          this.floatUnfinished();
          this.progress.done = index + 1;
          // เก็บทุกใบ — ไฟดับตอนใบที่ 12 ต้องรู้ว่า 11 ใบแรกออกไปแล้ว
          this.persist();
          this.saveNext(queue, index + 1, rateId);
        },
        error: (err) => {
          console.error('ออกบิลไม่สำเร็จ:', err);
          row.status = 'save_failed';
          row.error = extractErrorMessage(err, 'ออกบิลไม่สำเร็จ');
          row.errorCode = extractErrorCode(err);
          this.progress.done = index + 1;
          this.persist();
          // ใบนี้ไม่ผ่านก็ข้ามไปทำใบอื่นต่อ แล้วค่อยกลับมาแก้ทีหลัง
          this.saveNext(queue, index + 1, rateId);
        }
      });
  }

  /**
   * ส่ง replace ไปแล้วแต่ใบเดิมยังอยู่ — เก็บกวาดให้จากฝั่งนี้
   *
   * หลังบ้านคืนบิลใบใหม่มาแต่ไม่ได้ลบใบเดิมทิ้งจริง บ้านหลังนั้นเลยเหลือบิลของเดือนเดียวกัน
   * สองใบ ซึ่งลูกบ้านเห็นทั้งคู่ในพอร์ทัลและยอดค้างถูกนับซ้ำ
   *
   * ลบหลังใบใหม่ออกสำเร็จเท่านั้น — ลบก่อนแล้วใบใหม่ติดด่านของหลังบ้าน บ้านหลังนั้น
   * จะไม่เหลือบิลของเดือนนั้นเลย ส่วน 404 คือหลังบ้านลบให้เองแล้ว ปล่อยผ่านเงียบ ๆ
   */
  private dropReplacedBill(oldBillId: number | null, newBillId: number | null): void {
    if (!oldBillId || oldBillId === newBillId) return;

    this.meterReadingService.deleteBill(oldBillId).subscribe({
      error: (err: any) => {
        if (err?.status === 404) return;

        console.error('ลบบิลใบเดิมที่ถูกทับไม่สำเร็จ:', err);
        toast.error('ออกบิลใหม่แล้ว แต่ลบบิลเดิมบางรายการไม่สำเร็จ กรุณาลบที่หน้าประวัติบิล', {
          id: 'batch-replace-cleanup'
        });
      }
    });
  }

  // ==========================================
  // คิวที่ค้างจากครั้งก่อน (ไฟดับ/ปิดแท็บ)
  // ==========================================

  get pendingRestoreLeft(): number {
    return this.pendingRestore?.rows.filter((row) => row.status !== 'saved').length ?? 0;
  }

  resumeQueue(): void {
    const stored = this.pendingRestore;
    if (!stored) return;

    this.rows = stored.rows.filter((row) => row.status !== 'saved').map((row) => this.fromStored(row));
    this.seq = Math.max(0, ...this.rows.map((row) => row.seq));
    // แถวที่กู้มายังมีพิกัดของรูปติดมาด้วย ปุ่มบ้านใกล้เคียงจึงยังใช้ได้แม้ตัวรูปหายไปแล้ว
    this.refreshAllNearby();
    if (stored.rows[0]?.billingKey) this.billingKey = stored.rows[0].billingKey;
    this.pendingRestore = null;
    this.cdr.detectChanges();

    toast.success(`กู้คืนคิวเดิม ${this.rows.length} ใบแล้ว`, { id: 'batch-restore' });
  }

  discardQueue(): void {
    this.pendingRestore = null;
    clearQueue();
  }

  private fromStored(row: StoredRow): ScanRow {
    return {
      seq: row.seq,
      // คิวที่เก็บก่อนมีระบบนี้จะไม่มีรหัส — สร้างใหม่ให้ ยังดีกว่าไม่มีเลย
      // (แถวพวกนั้นกันซ้ำไม่ได้อยู่แล้วเพราะรหัสเดิมไม่เคยถูกส่งไปหลังบ้าน)
      clientUuid: row.clientUuid || newClientUuid(),
      file: null,
      fileKey: `restored|${row.seq}`,
      fileName: row.fileName,
      previewUrl: null,
      brokenImage: false,
      capturedAt: row.capturedAt ? new Date(row.capturedAt) : null,
      latitude: row.latitude,
      longitude: row.longitude,
      // ตัวรูปไม่ได้ถูกเก็บลงเครื่อง (ก้อนใหญ่เกินโควตา localStorage) จึงไม่มีรูปให้แนบแล้ว
      photoData: null,
      memberId: row.memberId,
      matchedBy: (row.matchedBy as ScanRow['matchedBy']) ?? 'none',
      matchedByCoords: false,
      matchConfidence: null,
      matchReason: null,
      candidates: [],
      nearby: [],
      warnings: [],
      unit: row.unit,
      confidence: row.confidence,
      confirmHighUsage: row.confirmHighUsage,
      confirmDigitChange: false,
      confirmLowConfidence: false,
      confirmDuplicateLocation: false,
      // คำยืนยันเรื่องเปลี่ยนมิเตอร์ผูกอยู่กับเลขตั้งต้นที่หลังบ้านส่งมาตอนจับคู่
      // คิวที่กู้มาไม่มีตัวเลือกบ้านติดมาแล้ว จึงไม่เหลืออะไรให้ยืนยันกับตัวเลขไหน
      confirmStalePhoto: false,
      confirmMeterReset: false,
      // ไม่มีรูปให้เทียบแล้ว ด่านติ๊กยืนยันจึงไม่ทำงานกับแถวนี้ (ดู needsStaffVerify)
      verifiedByStaff: false,
      oldMeterFinalUnit: null,
      croppedRead: false,
      // ตัวรูปไม่ได้ถูกเก็บไว้ ผลที่ AI เคยอ่านจึงยืนยันอะไรไม่ได้แล้ว
      // ต้องข้ามทั้งด่านจำนวนหลักและด่านความชัดไป (ดู digitsToSend / confidenceToSend)
      ocrUnit: null,
      meterDigits: null,
      ocrConfidence: null,
      // ค้างตอนกำลังยิง = ไม่รู้ผล ส่วนค้างตอนกำลังอ่าน = รูปไม่อยู่แล้ว ต้องกรอกเอง
      status: row.status === 'saving' ? 'unknown' : row.status === 'reading' ? 'read_failed' : (row.status as RowStatus),
      error: row.status === 'reading' ? 'ภาพไม่ได้ถูกเก็บไว้ กรุณากรอกเลขเอง' : row.error,
      // รหัสด่านไม่ได้ถูกเก็บลงเครื่อง — กดออกบิลซ้ำแล้วหลังบ้านจะตีกลับมาใหม่พร้อมรหัสเอง
      errorCode: null,
      billId: row.billId
    };
  }

  /** เก็บคิวลงเครื่องทุกครั้งที่มีอะไรเปลี่ยน จุดที่พังคือไฟดับกลางคิว */
  private persist(): void {
    if (!this.isBrowser) return;

    const unfinished = this.rows.filter((row) => row.status !== 'saved');
    if (!unfinished.length) {
      clearQueue();
      return;
    }

    saveQueue({
      savedAt: Date.now(),
      adminId: this.auth.admin()?.id ?? null,
      rows: this.rows.map((row) => this.toStored(row))
    });
  }

  private toStored(row: ScanRow): StoredRow {
    return {
      seq: row.seq,
      clientUuid: row.clientUuid,
      fileName: row.fileName,
      capturedAt: row.capturedAt ? row.capturedAt.toISOString() : null,
      latitude: row.latitude,
      longitude: row.longitude,
      memberId: row.memberId,
      matchedBy: row.matchedBy,
      matchMeters: null,
      billingKey: this.billingKey,
      billingFromPhoto: false,
      unit: row.unit,
      confidence: row.confidence,
      confirmHighUsage: row.confirmHighUsage,
      status: row.status,
      error: row.error,
      billId: row.billId
    };
  }
}
