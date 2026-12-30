import { STABLE_RANGE } from './stableRange.js';

/** Runs in the isolated download process. Public destinations are checked again at connection time. */
export const RANGED_DOWNLOAD=String.raw`import concurrent.futures, http.client, ipaddress, re, socket, threading, urllib.error, urllib.parse
_original_resolve=socket.getaddrinfo
def public_addrs(*args,**kwargs):
    rows=_original_resolve(*args,**kwargs)
    for row in rows:
        addr=ipaddress.ip_address(row[4][0].split("%")[0])
        ip=getattr(addr,"ipv4_mapped",None) or addr
        if not ip.is_global or ip.is_multicast or ip.is_loopback or ip.is_link_local or ip.is_unspecified:
            raise OSError("禁止访问非公网地址")
    return rows
socket.getaddrinfo=public_addrs
def checked(url):
    u=urllib.parse.urlsplit(url)
    if u.scheme!="https" or not u.hostname or u.username or u.password or "\\" in url or any(ord(x)<32 for x in url):
        raise ValueError("禁止不安全的下载地址")
    if u.hostname.rstrip(".").endswith((".local",".internal","localhost")): raise ValueError("目标地址受限")
    return u
class Redirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,req,fp,code,msg,headers,newurl):
        dest=checked(newurl)
        origin=checked(req.full_url)
        hops=getattr(req,"_hop_headers",None)
        if isinstance(hops,list):hops.append((origin.netloc,headers))
        if re.search(r"(?:^|/)(?:login|signin|sign-in|oauth|authorize)(?:/|$)",dest.path,re.I):
            raise RuntimeError("源站要求登录或授权")
        redirect=super().redirect_request(req,fp,code,msg,headers,newurl)
        if redirect and isinstance(hops,list):redirect._hop_headers=hops
        if redirect and (dest.hostname,dest.port or 443)==(origin.hostname,origin.port or 443):
            auth=req.get_header("Authorization")
            if auth:redirect.add_unredirected_header("Authorization",auth)
        return redirect
urllib.request.install_opener(urllib.request.build_opener(urllib.request.ProxyHandler({}),Redirect()))
max_rate=float(os.environ.get("STELAXIS_MAX_MBPS","0"))*1048576
rate_lock=threading.Lock()
rate_start=time.monotonic()
received=0
def throttle(n):
    global received
    if max_rate<=0: return
    with rate_lock:
        received+=n
        wait=rate_start+received/max_rate-time.monotonic()
    if wait>0: time.sleep(wait)
`.trim().split('\n').concat(STABLE_RANGE);
