import { Directive, ElementRef, Input, OnDestroy, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Subscription } from 'rxjs';
import { API_BASE_URL } from './api.config';

/** Load private meter evidence with the normal authenticated HTTP interceptor. */
@Directive({ selector: 'img[securePhoto]', standalone: true })
export class SecurePhotoDirective implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly element = inject<ElementRef<HTMLImageElement>>(ElementRef);
  private request?: Subscription;
  private objectUrl?: string;

  @Input() set securePhoto(url: string | null | undefined) {
    this.clear();
    const img = this.element.nativeElement;
    img.removeAttribute('src');
    if (!url) return;
    if (!url.startsWith(`${API_BASE_URL}/uploads/`)) {
      img.src = url;
      return;
    }
    this.request = this.http.get(url, { responseType: 'blob' }).subscribe({
      next: blob => { this.objectUrl = URL.createObjectURL(blob); img.src = this.objectUrl; },
      error: () => img.dispatchEvent(new Event('error')),
    });
  }
  private clear(): void {
    this.request?.unsubscribe();
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = undefined;
  }
  ngOnDestroy(): void { this.clear(); }
}
