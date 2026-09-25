import { VillageService } from '../../../village/services/village.service';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { of } from 'rxjs';
import { AuthService } from '../../services/auth.service';
import { RegisterComponent } from './register';

describe('RegisterComponent', () => {
  let fixture: ComponentFixture<RegisterComponent>;
  let component: RegisterComponent;
  let register: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    register = vi.fn(() => of({ access_token: 'test-token', user: { id: 2, role: 'admin' } }));
    await TestBed.configureTestingModule({
      imports: [RegisterComponent],
      providers: [{ provide: VillageService, useValue: { getProvinces: () => of([]), getDistricts: () => of([]), getSubdistricts: () => of([]) } }, provideRouter([]), { provide: AuthService, useValue: { register } }],
    }).compileComponents();
    vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    fixture = TestBed.createComponent(RegisterComponent);
    component = fixture.componentInstance;
    component.form.setValue({
      village_name: 'ทดสอบ', village_no: '1', provinces_id: 1, districts_id: 1, subdistricts_id: 1,
      fname: 'สมชาย', lname: 'ใจดี', email: 'staff@example.com',
      password: '12345678', confirmPassword: '12345678',
    });
    fixture.detectChanges();
  });

  it('requires a village and complete address', () => {
    component.form.patchValue({ village_name: '', subdistricts_id: 0 });
    component.onSubmit();
    expect(register).not.toHaveBeenCalled();
  });

  it('rejects seven-character passwords before sending a request', () => {
    component.form.patchValue({ password: '1234567', confirmPassword: '1234567' });
    component.onSubmit();
    expect(component.password.hasError('minlength')).toBe(true);
    expect(register).not.toHaveBeenCalled();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('รหัสผ่านต้องยาวอย่างน้อย 8 ตัวอักษร');
  });

  it('submits a valid eight-character password without the confirmation field', () => {
    component.onSubmit();
    expect(register).toHaveBeenCalledWith({
      village_name: 'ทดสอบ', village_no: '1', provinces_id: 1, districts_id: 1, subdistricts_id: 1,
      fname: 'สมชาย', lname: 'ใจดี', email: 'staff@example.com', password: '12345678',
    });
  });

  it('rejects mismatched confirmation and shows a usable password toggle', () => {
    component.form.patchValue({ confirmPassword: 'different' });
    component.onSubmit();
    expect(register).not.toHaveBeenCalled();
    const toggle = fixture.nativeElement.querySelector('.toggle-password') as HTMLButtonElement;
    expect(toggle.textContent?.trim()).toBe('แสดง');
    toggle.click();
    fixture.detectChanges();
    expect(toggle.textContent?.trim()).toBe('ซ่อน');
    expect(fixture.nativeElement.querySelector('#password').type).toBe('text');
  });
});
