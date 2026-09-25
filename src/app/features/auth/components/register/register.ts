import { Component, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  AbstractControl,
  FormBuilder,
  ReactiveFormsModule,
  ValidationErrors,
  Validators
} from '@angular/forms';
import { Router, RouterModule } from '@angular/router';
import { toast } from 'ngx-sonner';
import { VillageService, LocationOption } from '../../../village/services/village.service';
import { AuthService } from '../../services/auth.service';
import { extractErrorMessage } from '../../services/auth-error';

// ตรวจว่ารหัสผ่านทั้งสองช่องตรงกัน (ติดไว้ที่ตัว group ไม่ใช่ที่ control)
function passwordsMatch(group: AbstractControl): ValidationErrors | null {
  const password = group.get('password')?.value;
  const confirmPassword = group.get('confirmPassword')?.value;
  return password && confirmPassword && password !== confirmPassword ? { mismatch: true } : null;
}

@Component({
  selector: 'app-register',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, RouterModule],
  templateUrl: './register.html',
  styleUrls: ['../../auth-shared.css', './register.css']
})
export class RegisterComponent {
  private fb = inject(FormBuilder);
  private auth = inject(AuthService);
  private router = inject(Router);
  private villages = inject(VillageService);
  readonly provinces = signal<LocationOption[]>([]);
  readonly districts = signal<LocationOption[]>([]);
  readonly subdistricts = signal<LocationOption[]>([]);
  readonly locationError = signal('');

  constructor() { this.loadProvinces(); }

  loadProvinces(): void {
    this.locationError.set('');
    this.villages.getProvinces().subscribe({ next: rows => this.provinces.set(rows), error: () => this.locationError.set('โหลดจังหวัดไม่สำเร็จ กรุณาลองอีกครั้ง') });
  }
  provinceChanged(): void {
    this.form.patchValue({ districts_id: 0, subdistricts_id: 0 });
    this.districts.set([]); this.subdistricts.set([]); this.locationError.set('');
    const id = this.form.controls.provinces_id.value;
    if (id) this.villages.getDistricts(id).subscribe({ next: rows => { if (this.form.controls.provinces_id.value === id) this.districts.set(rows); }, error: () => this.locationError.set('โหลดอำเภอไม่สำเร็จ กรุณาเลือกจังหวัดอีกครั้ง') });
  }
  districtChanged(): void {
    this.form.patchValue({ subdistricts_id: 0 }); this.subdistricts.set([]); this.locationError.set('');
    const id = this.form.controls.districts_id.value;
    if (id) this.villages.getSubdistricts(id).subscribe({ next: rows => { if (this.form.controls.districts_id.value === id) this.subdistricts.set(rows); }, error: () => this.locationError.set('โหลดตำบลไม่สำเร็จ กรุณาเลือกอำเภออีกครั้ง') });
  }

  submitting = signal(false);
  errorMessage = signal('');
  showPassword = signal(false);

  form = this.fb.nonNullable.group(
    {
      // ชื่อและนามสกุลยาวได้ 45 ตัวอักษร รหัสผ่านขั้นต่ำตรงกับ API
      village_name: ['', [Validators.required, Validators.pattern(/\S/), Validators.maxLength(200)]],
      village_no: ['', [Validators.required, Validators.pattern(/\S/), Validators.maxLength(45)]],
      provinces_id: [0, [Validators.min(1)]],
      districts_id: [0, [Validators.min(1)]],
      subdistricts_id: [0, [Validators.min(1)]],
      fname: ['', [Validators.required, Validators.maxLength(45)]],
      lname: ['', [Validators.required, Validators.maxLength(45)]],
      email: ['', [Validators.required, Validators.email, Validators.maxLength(100)]],
      password: ['', [Validators.required, Validators.minLength(8), Validators.maxLength(45)]],
      confirmPassword: ['', [Validators.required]]
    },
    { validators: passwordsMatch }
  );

  get fname() {
    return this.form.controls.fname;
  }

  get lname() {
    return this.form.controls.lname;
  }

  get email() {
    return this.form.controls.email;
  }

  get password() {
    return this.form.controls.password;
  }

  get confirmPassword() {
    return this.form.controls.confirmPassword;
  }

  togglePassword(): void {
    this.showPassword.update((v) => !v);
  }

  onSubmit(): void {
    if (this.submitting()) return;

    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    this.submitting.set(true);
    this.errorMessage.set('');

    // สร้างบัญชีและหมู่บ้านพร้อมกัน; ไม่ส่งรหัสหมู่บ้านหรือสิทธิ์จาก client
    const { confirmPassword, ...payload } = this.form.getRawValue();
    this.form.disable();

    this.auth.register(payload).subscribe({
      next: () => {
        // สมัครเสร็จหลังบ้านคืน admin กลับมา AuthService เก็บ session ให้แล้ว เข้า home ได้เลย
        toast.success('สมัครสมาชิกสำเร็จ', { id: 'register-success' });
        this.router.navigateByUrl('/village-settings');
      },
      error: (err) => {
        this.submitting.set(false);
        this.form.enable();
        this.errorMessage.set(
          extractErrorMessage(err, 'สมัครสมาชิกไม่สำเร็จ กรุณาลองใหม่อีกครั้ง')
        );
      }
    });
  }
}
