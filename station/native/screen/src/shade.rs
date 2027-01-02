// The scaler where the GPU has no video processor (Microsoft's Basic Render Driver: a Windows 365 Cloud PC, a VM
// without a GPU; its device answers E_NOINTERFACE for ID3D11VideoDevice): pixel shaders draw the part of the picture
// into the view's size, as BGRA, or as NV12 the way the video processor makes it (BT.709, studio range) through the
// NV12 texture's two planes' render target views (R8 the luma, R8G8 the chroma at half the size). Shrunk, each pixel
// the mean of four bilinear taps over what it covers, so text keeps its strokes.
use windows::Win32::Graphics::Direct3D::Fxc::D3DCompile;
use windows::Win32::Graphics::Direct3D::{D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST, D3D11_SRV_DIMENSION_TEXTURE2D, ID3DBlob};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::core::{PCSTR, Result, s};

const SHADER: &str = r"
Texture2D<float4> picture : register(t0);
SamplerState linear_clamp : register(s0);
// As fractions of the picture: the part drawn (left, top, width, height), a target pixel's size, a picture pixel's.
cbuffer Part : register(b0) { float4 part; float2 pixel; float2 texel; };

struct Out { float4 at : SV_POSITION; float2 uv : TEXCOORD0; };

Out vs(uint id : SV_VertexID) {
    // One triangle over the whole target.
    float2 uv = float2((id << 1) & 2, id & 2);
    Out o;
    o.at = float4(uv * float2(2, -2) + float2(-1, 1), 0, 1);
    o.uv = uv;
    return o;
}

// A bilinear tap, kept to the part's own pixels (what is beside a part framed alone is not blended in at its edges).
float3 tap(float2 at) {
    return picture.SampleLevel(linear_clamp, clamp(at, part.xy + texel * 0.5, part.xy + part.zw - texel * 0.5), 0).rgb;
}

// The colour over a target pixel `size` (of one target pixel) wide: four bilinear taps a quarter in from its corners.
float3 colour(float2 uv, float size) {
    float2 at = part.xy + uv * part.zw;
    float2 d = pixel * size * 0.25;
    return (tap(at + float2(-d.x, -d.y)) + tap(at + float2(d.x, -d.y)) + tap(at + float2(-d.x, d.y)) + tap(at + float2(d.x, d.y))) * 0.25;
}

float4 bgra(Out i) : SV_TARGET {
    return float4(colour(i.uv, 1), 1);
}

float luma(Out i) : SV_TARGET {
    return 16.0 / 255 + dot(colour(i.uv, 1), float3(0.2126, 0.7152, 0.0722)) * (219.0 / 255);
}

float2 chroma(Out i) : SV_TARGET {
    float3 c = colour(i.uv, 2);
    return 128.0 / 255 + float2(dot(c, float3(-0.1146, -0.3854, 0.5)), dot(c, float3(0.5, -0.4542, -0.0458))) * (224.0 / 255);
}
";

fn compile(entry: PCSTR, target: PCSTR) -> Result<ID3DBlob> {
    let mut code = None;
    unsafe { D3DCompile(SHADER.as_ptr().cast(), SHADER.len(), None, None, None, entry, target, 0, 0, &mut code, None)? };
    Ok(code.unwrap())
}

fn bytes(blob: &ID3DBlob) -> &[u8] {
    unsafe { std::slice::from_raw_parts(blob.GetBufferPointer() as *const u8, blob.GetBufferSize()) }
}

/// The shaders for one output format (BGRA, or NV12's two planes).
pub struct Shade {
    vs: ID3D11VertexShader,
    /// The pixel shaders, each with the format of the view it draws into: BGRA's one, or NV12's luma then chroma.
    ps: Vec<(ID3D11PixelShader, DXGI_FORMAT)>,
    sampler: ID3D11SamplerState,
    constants: ID3D11Buffer,
}

impl Shade {
    pub fn new(device: &ID3D11Device, format: DXGI_FORMAT) -> Result<Shade> {
        if format == DXGI_FORMAT_NV12 {
            let support = unsafe { device.CheckFormatSupport(DXGI_FORMAT_NV12)? };
            if support & D3D11_FORMAT_SUPPORT_RENDER_TARGET.0 as u32 == 0 {
                return Err(windows::core::Error::new(windows::Win32::Foundation::E_NOTIMPL, "this GPU has no video processor and cannot draw into NV12"));
            }
        }
        let shaders: &[(PCSTR, DXGI_FORMAT)] = if format == DXGI_FORMAT_NV12 { &[(s!("luma"), DXGI_FORMAT_R8_UNORM), (s!("chroma"), DXGI_FORMAT_R8G8_UNORM)] } else { &[(s!("bgra"), format)] };
        let vs_code = compile(s!("vs"), s!("vs_4_0"))?;
        let (mut vs, mut sampler, mut constants) = (None, None, None);
        let mut ps = Vec::new();
        unsafe {
            device.CreateVertexShader(bytes(&vs_code), None, Some(&mut vs))?;
            for (entry, view) in shaders {
                let mut made = None;
                device.CreatePixelShader(bytes(&compile(*entry, s!("ps_4_0"))?), None, Some(&mut made))?;
                ps.push((made.unwrap(), *view));
            }
            let desc = D3D11_SAMPLER_DESC {
                Filter: D3D11_FILTER_MIN_MAG_MIP_LINEAR,
                AddressU: D3D11_TEXTURE_ADDRESS_CLAMP,
                AddressV: D3D11_TEXTURE_ADDRESS_CLAMP,
                AddressW: D3D11_TEXTURE_ADDRESS_CLAMP,
                MaxLOD: f32::MAX,
                ..Default::default()
            };
            device.CreateSamplerState(&desc, Some(&mut sampler))?;
            let desc = D3D11_BUFFER_DESC { ByteWidth: 32, Usage: D3D11_USAGE_DEFAULT, BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32, ..Default::default() };
            device.CreateBuffer(&desc, None, Some(&mut constants))?;
        }
        Ok(Shade { vs: vs.unwrap(), ps, sampler: sampler.unwrap(), constants: constants.unwrap() })
    }

    /// `crop` of `source` (BGRA, a shader resource; left, top, width, height in its pixels) drawn into `target` (`to`).
    pub fn run(&mut self, device: &ID3D11Device, context: &ID3D11DeviceContext, source: &ID3D11Texture2D, crop: (u32, u32, u32, u32), target: &ID3D11Texture2D, to: (u32, u32)) -> Result<()> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { source.GetDesc(&mut desc) };
        let (w, h) = (desc.Width as f32, desc.Height as f32);
        let (x, y, cw, ch) = (crop.0 as f32, crop.1 as f32, crop.2 as f32, crop.3 as f32);
        let constants = [x / w, y / h, cw / w, ch / h, cw / w / to.0 as f32, ch / h / to.1 as f32, 1.0 / w, 1.0 / h];
        let view_desc = D3D11_SHADER_RESOURCE_VIEW_DESC {
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            ViewDimension: D3D11_SRV_DIMENSION_TEXTURE2D,
            Anonymous: D3D11_SHADER_RESOURCE_VIEW_DESC_0 { Texture2D: D3D11_TEX2D_SRV { MostDetailedMip: 0, MipLevels: 1 } },
        };
        let mut view = None;
        unsafe {
            device.CreateShaderResourceView(source, Some(&view_desc), Some(&mut view))?;
            context.UpdateSubresource(&self.constants, 0, None, constants.as_ptr().cast(), 0, 0);
            context.IASetInputLayout(None);
            context.IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            context.VSSetShader(&self.vs, None);
            context.PSSetShaderResources(0, Some(&[view]));
            context.PSSetSamplers(0, Some(&[Some(self.sampler.clone())]));
            context.PSSetConstantBuffers(0, Some(&[Some(self.constants.clone())]));
        }
        for (i, (ps, format)) in self.ps.iter().enumerate() {
            // NV12's chroma: half the size each way.
            let (vw, vh) = if i == 0 { to } else { (to.0 / 2, to.1 / 2) };
            let rtv_desc = D3D11_RENDER_TARGET_VIEW_DESC {
                Format: *format,
                ViewDimension: D3D11_RTV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_RENDER_TARGET_VIEW_DESC_0 { Texture2D: D3D11_TEX2D_RTV { MipSlice: 0 } },
            };
            let mut out = None;
            unsafe {
                device.CreateRenderTargetView(target, Some(&rtv_desc), Some(&mut out))?;
                let viewport = D3D11_VIEWPORT { TopLeftX: 0.0, TopLeftY: 0.0, Width: vw as f32, Height: vh as f32, MinDepth: 0.0, MaxDepth: 1.0 };
                context.OMSetRenderTargets(Some(&[out]), None);
                context.RSSetViewports(Some(&[viewport]));
                context.PSSetShader(ps, None);
                context.Draw(3, 0);
            }
        }
        unsafe {
            // Nothing left bound: the picture can be written again, the target read by the encoder.
            context.PSSetShaderResources(0, Some(&[None]));
            context.OMSetRenderTargets(None, None);
        }
        Ok(())
    }
}
